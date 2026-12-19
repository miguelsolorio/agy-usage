import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_WIDGET_STDOUT_BUF, UI_LIMITS } from './constants.mjs';
import { isExecutable } from './usage.mjs';

export function computeFileSha1(filePath) {
  try {
    return createHash('sha1').update(readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

export function createWidgetSupervisor({
  widgetBin,
  widgetSrc = null,
  dataDir = null,
  logoPng,
  platform = process.platform,
  env = process.env,
  getSettings,
  getStatePayload,
  onAction,
  onVisibilityChange,
  onStatusChange,
}) {
  let widgetProc = null;
  let widgetRestarts = 0;
  let widgetRestartTimer = null;
  let shuttingDown = false;
  let hudVisible = false;
  let compilePromise = null;
  let compileFailed = false;

  const disabledByEnv = env.AGY_USAGE_DISABLE_WIDGET === '1';
  const cachedBinDir = dataDir ? join(dataDir, 'bin') : null;
  const cachedBinPath = cachedBinDir ? join(cachedBinDir, 'agy-usage-widget') : null;
  const cachedHashPath = cachedBinDir ? join(cachedBinDir, 'agy-usage-widget.sha1') : null;

  function resolveExistingBinary() {
    if (isExecutable(widgetBin)) return widgetBin;
    if (cachedBinPath && cachedHashPath && isExecutable(cachedBinPath) && widgetSrc && existsSync(widgetSrc)) {
      const expected = computeFileSha1(widgetSrc);
      try {
        const stored = readFileSync(cachedHashPath, 'utf-8').trim();
        if (expected && stored === expected) return cachedBinPath;
      } catch {
        // hash missing or unreadable; will recompile
      }
    }
    return null;
  }

  function canBuildOnDemand() {
    return (
      platform === 'darwin' &&
      !disabledByEnv &&
      !compileFailed &&
      Boolean(widgetSrc && existsSync(widgetSrc) && cachedBinPath)
    );
  }

  function canRun() {
    if (platform !== 'darwin' || disabledByEnv) return false;
    return Boolean(resolveExistingBinary()) || canBuildOnDemand();
  }

  function isBuilding() {
    return Boolean(compilePromise);
  }

  function isRunning() {
    return Boolean(widgetProc);
  }

  function isHudActive() {
    return Boolean(widgetProc) && hudVisible;
  }

  function compileWidgetOnDemand() {
    if (compilePromise) return compilePromise;
    if (!canBuildOnDemand()) return Promise.resolve(null);

    const srcHash = computeFileSha1(widgetSrc);
    if (!srcHash) return Promise.resolve(null);

    mkdirSync(cachedBinDir, { recursive: true });
    const tmpBin = `${cachedBinPath}.tmp-${process.pid}`;
    console.log('[agy-usage] compiling native macOS HUD widget on first launch...');

    compilePromise = new Promise((resolve) => {
      execFile(
        'swiftc',
        [
          '-O',
          '-framework', 'AppKit',
          '-framework', 'CoreGraphics',
          '-framework', 'Foundation',
          widgetSrc,
          '-o', tmpBin,
        ],
        { timeout: 60000, maxBuffer: 2 * 1024 * 1024, env: { ...env } },
        (err, _stdout, stderr) => {
          compilePromise = null;
          if (err) {
            compileFailed = true;
            const detail = (stderr || err.message || '').trim().split('\n')[0];
            console.error(
              `[agy-usage] could not build macOS HUD (install Xcode Command Line Tools via 'xcode-select --install'): ${detail}`
            );
            onStatusChange?.();
            resolve(null);
            return;
          }
          try {
            chmodSync(tmpBin, 0o755);
            renameSync(tmpBin, cachedBinPath);
            writeFileSync(cachedHashPath, srcHash + '\n', 'utf-8');
            console.log('[agy-usage] compiled native macOS HUD widget successfully');
            onStatusChange?.();
            resolve(cachedBinPath);
          } catch (fsErr) {
            compileFailed = true;
            console.error('[agy-usage] failed to finalize compiled HUD binary:', fsErr.message);
            onStatusChange?.();
            resolve(null);
          }
        }
      );
    });

    onStatusChange?.();
    return compilePromise;
  }

  function pushState() {
    if (!widgetProc || !widgetProc.stdin || widgetProc.stdin.destroyed) return;
    try {
      const payload = {
        type: 'state',
        ...getStatePayload(),
        limits: UI_LIMITS,
      };
      widgetProc.stdin.write(JSON.stringify(payload) + '\n');
    } catch {
      // ignore broken pipe; exit handler cleans up
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.action === 'visibility') {
      const wasVisible = hudVisible;
      hudVisible = Boolean(msg.visible);
      onVisibilityChange?.(hudVisible, wasVisible);
      return;
    }
    onAction?.(msg);
  }

  function launchBinary(binPath) {
    if (shuttingDown || widgetProc || !getSettings().widgetEnabled) return;
    try {
      const widgetArgs = [];
      if (logoPng && existsSync(logoPng)) {
        widgetArgs.push('--logo', logoPng);
      }
      if (env.AGY_BUNDLE_ID && env.AGY_BUNDLE_ID.trim()) {
        widgetArgs.push('--bundle-id', env.AGY_BUNDLE_ID.trim());
      }

      const proc = spawn(binPath, widgetArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...env },
      });
      widgetProc = proc;
      let stdoutBuf = '';

      // Prevent unhandled async 'error' events (e.g. spawn EACCES or stdin EPIPE) from crashing the sidecar
      proc.on('error', (err) => {
        console.error('[agy-usage] widget process error:', err.message);
        if (widgetProc === proc) {
          widgetProc = null;
          hudVisible = false;
        }
      });

      if (proc.stdin) {
        proc.stdin.on('error', (err) => {
          if (err?.code !== 'EPIPE' && err?.code !== 'ERR_STREAM_DESTROYED') {
            console.error('[agy-usage] widget stdin error:', err.message);
          }
        });
      }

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
            handleMessage(JSON.parse(line));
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
        if (widgetProc === proc) {
          widgetProc = null;
          const wasVisible = hudVisible;
          hudVisible = false;
          if (wasVisible) onVisibilityChange?.(false, true);
        }
        if (shuttingDown || !getSettings().widgetEnabled) return;
        if (widgetRestarts < 5) {
          widgetRestarts += 1;
          const delayMs = Math.min(10000, widgetRestarts * 1500);
          console.error(
            `[agy-usage] widget exited (code=${code}, signal=${signal}); restarting in ${delayMs}ms`
          );
          widgetRestartTimer = setTimeout(() => start(), delayMs);
        } else {
          console.error('[agy-usage] widget exceeded max restarts; staying stopped until re-enabled');
        }
      });

      const healthyTimer = setTimeout(() => {
        if (widgetProc === proc) widgetRestarts = 0;
      }, 10000);
      if (typeof healthyTimer.unref === 'function') healthyTimer.unref();

      pushState();
      onStatusChange?.();
    } catch (err) {
      console.error('[agy-usage] failed to start widget:', err.message);
      widgetProc = null;
      hudVisible = false;
    }
  }

  function start() {
    if (shuttingDown || widgetProc || !getSettings().widgetEnabled || !canRun()) return;
    if (widgetRestartTimer) {
      clearTimeout(widgetRestartTimer);
      widgetRestartTimer = null;
    }

    const binPath = resolveExistingBinary();
    if (binPath) {
      launchBinary(binPath);
      return;
    }

    if (canBuildOnDemand()) {
      compileWidgetOnDemand().then((compiledPath) => {
        if (compiledPath && !shuttingDown && !widgetProc && getSettings().widgetEnabled) {
          launchBinary(compiledPath);
        }
      });
    }
  }

  function stop({ permanent = false } = {}) {
    if (permanent) shuttingDown = true;
    if (widgetRestartTimer) {
      clearTimeout(widgetRestartTimer);
      widgetRestartTimer = null;
    }
    if (!widgetProc) {
      hudVisible = false;
      return;
    }
    const proc = widgetProc;
    widgetProc = null;
    const wasVisible = hudVisible;
    hudVisible = false;
    if (wasVisible) onVisibilityChange?.(false, true);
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

  function restart() {
    if (shuttingDown || !getSettings().widgetEnabled) return;
    compileFailed = false;
    stop({ permanent: false });
    widgetRestarts = 0;
    start();
  }

  function resetRestarts() {
    widgetRestarts = 0;
    compileFailed = false;
  }

  return {
    canRun,
    isBuilding,
    isRunning,
    isHudActive,
    resolveExistingBinary,
    pushState,
    start,
    stop,
    restart,
    resetRestarts,
  };
}
