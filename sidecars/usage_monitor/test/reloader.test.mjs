import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createHotReloader } from '../lib/reloader.mjs';

function setupFixture() {
  const root = mkdtempSync(join(tmpdir(), 'agy-usage-reload-'));
  const sidecarDir = join(root, 'sidecars', 'usage_monitor');
  const libDir = join(sidecarDir, 'lib');
  const binDir = join(sidecarDir, 'bin');
  const assetsDir = join(root, 'assets');
  mkdirSync(libDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(assetsDir, { recursive: true });

  writeFileSync(join(sidecarDir, 'main.mjs'), 'export const v = 1;\n');
  writeFileSync(join(libDir, 'poller.mjs'), 'export const p = 1;\n');
  writeFileSync(join(sidecarDir, 'index.html'), '<html></html>\n');
  writeFileSync(join(sidecarDir, 'styles.css'), 'body { color: black; }\n');
  writeFileSync(join(sidecarDir, 'app.js'), 'console.log(1);\n');
  writeFileSync(join(binDir, 'agy-usage-widget'), 'bin-v1');
  writeFileSync(join(assetsDir, 'antigravity-logo.png'), 'png-v1');
  writeFileSync(join(assetsDir, 'logo.svg'), '<svg/>');
  writeFileSync(join(assetsDir, 'gemini-logo.svg'), '<svg/>');

  return { root, sidecarDir, libDir, binDir, assetsDir, widgetBin: join(binDir, 'agy-usage-widget') };
}

describe('createHotReloader', () => {
  it('distinguishes CSS-only, UI core, widget binary, and backend changes and ignores no-op overwrites', () => {
    const f = setupFixture();
    try {
      const events = [];
      const reloader = createHotReloader({
        sidecarDir: f.sidecarDir,
        pluginRoot: f.root,
        widgetBin: f.widgetBin,
        onUiChange: (_next, flags) => events.push({ type: 'ui', cssOnly: flags.cssOnly }),
        onWidgetChange: () => events.push({ type: 'widget' }),
        onBackendChange: () => events.push({ type: 'backend' }),
      });

      const v0 = reloader.getVersions();

      // Identical content rewrite (e.g. rsync touch) must not trigger anything
      writeFileSync(join(f.sidecarDir, 'styles.css'), 'body { color: black; }\n');
      reloader.evaluate();
      assert.equal(events.length, 0);

      // CSS-only change -> cssOnly: true
      writeFileSync(join(f.sidecarDir, 'styles.css'), 'body { color: red; }\n');
      reloader.evaluate();
      assert.deepEqual(events, [{ type: 'ui', cssOnly: true }]);
      assert.notEqual(reloader.getVersions().cssHash, v0.cssHash);
      assert.equal(reloader.getVersions().uiCoreHash, v0.uiCoreHash);

      // JS change -> cssOnly: false
      writeFileSync(join(f.sidecarDir, 'app.js'), 'console.log(2);\n');
      reloader.evaluate();
      assert.deepEqual(events[1], { type: 'ui', cssOnly: false });
      assert.notEqual(reloader.getVersions().uiCoreHash, v0.uiCoreHash);

      // Swift widget binary change -> widget restart only
      writeFileSync(f.widgetBin, 'bin-v2');
      reloader.evaluate();
      assert.deepEqual(events[2], { type: 'widget' });

      // Backend lib/*.mjs change -> backend restart
      writeFileSync(join(f.libDir, 'poller.mjs'), 'export const p = 2;\n');
      reloader.evaluate();
      assert.deepEqual(events[3], { type: 'backend' });

      reloader.stop();
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('detects atomic rsync-style temp+rename replacements via directory watcher', async () => {
    const f = setupFixture();
    try {
      let seen = null;
      const done = new Promise((resolve) => {
        const reloader = createHotReloader({
          sidecarDir: f.sidecarDir,
          pluginRoot: f.root,
          widgetBin: f.widgetBin,
          debounceMs: 50,
          onUiChange: (next, flags) => {
            seen = { next, flags };
            reloader.stop();
            resolve();
          },
        });
        reloader.start();

        // Simulate rsync atomic replace (write tmp then rename over styles.css)
        setTimeout(() => {
          const tmp = join(f.sidecarDir, '.styles.css.tmp');
          writeFileSync(tmp, 'body { color: blue; }\n');
          renameSync(tmp, join(f.sidecarDir, 'styles.css'));
        }, 40);
      });

      await Promise.race([
        done,
        new Promise((_, reject) => setTimeout(() => reject(new Error('watcher timeout')), 3000)),
      ]);
      assert.equal(seen?.flags?.cssOnly, true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});
