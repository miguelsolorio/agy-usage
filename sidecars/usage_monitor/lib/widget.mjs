import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { MAX_WIDGET_STDOUT_BUF, UI_LIMITS } from './constants.mjs';
import { isExecutable } from './usage.mjs';

export function createWidgetSupervisor({
  widgetBin,
  logoPng,
  platform = process.platform,
  env = process.env,
  getSettings,
  getStatePayload,
  onAction,
  onVisibilityChange,
}) {
  let widgetProc = null;
  let widgetRestarts = 0;
  let widgetRestartTimer = null;
  let shuttingDown = false;
  let hudVisible = false;

  const disabledByEnv = env.AGY_USAGE_DISABLE_WIDGET === '1';

  function canRun() {
    return platform === 'darwin' && !disabledByEnv && isExecutable(widgetBin);
  }

  function isRunning() {
    return Boolean(widgetProc);
  }

  function isHudActive() {
    return Boolean(widgetProc) && hudVisible;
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

  function start() {
    if (shuttingDown || widgetProc || !getSettings().widgetEnabled || !canRun()) return;
    if (widgetRestartTimer) {
      clearTimeout(widgetRestartTimer);
      widgetRestartTimer = null;
    }

    try {
      const widgetArgs = [];
      if (logoPng && existsSync(logoPng)) {
        widgetArgs.push('--logo', logoPng);
      }
      if (env.AGY_BUNDLE_ID && env.AGY_BUNDLE_ID.trim()) {
        widgetArgs.push('--bundle-id', env.AGY_BUNDLE_ID.trim());
      }

      const proc = spawn(widgetBin, widgetArgs, {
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
    } catch (err) {
      console.error('[agy-usage] failed to start widget:', err.message);
      widgetProc = null;
      hudVisible = false;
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
    if (shuttingDown || !getSettings().widgetEnabled || !canRun()) return;
    stop({ permanent: false });
    widgetRestarts = 0;
    start();
  }

  function resetRestarts() {
    widgetRestarts = 0;
  }

  return {
    canRun,
    isRunning,
    isHudActive,
    pushState,
    start,
    stop,
    restart,
    resetRestarts,
  };
}
