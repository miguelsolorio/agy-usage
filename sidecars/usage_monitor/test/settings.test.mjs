import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { UI_LIMITS } from '../lib/constants.mjs';
import { loadSettings, sanitizeSettings, saveSettings } from '../lib/settings.mjs';

describe('sanitizeSettings', () => {
  it('returns safe defaults for invalid or empty input', () => {
    const s = sanitizeSettings(null, 'darwin');
    assert.equal(s.widgetEnabled, true);
    assert.equal(s.displayMode, 'remaining');
    assert.equal(s.resetFormat, 'relative');
    assert.equal(s.barStyle, 'classic');
    assert.equal(s.primaryBucketId, 'gemini-5h');
    assert.equal(s.pollIntervalSec, 120);
    assert.equal(s.widgetPosition, null);
    assert.equal(s.widgetSize, null);
    assert.equal(s.popoverWidth, null);
    assert.equal(sanitizeSettings({ primaryBucketId: '   ' }).primaryBucketId, 'gemini-5h');
    assert.equal(sanitizeSettings({ primaryBucketId: 'gemini-weekly' }).primaryBucketId, 'gemini-weekly');
  });

  it('migrates legacy 30s poll interval to 60s and rejects unknown intervals', () => {
    assert.equal(sanitizeSettings({ pollIntervalSec: 30 }).pollIntervalSec, 60);
    assert.equal(sanitizeSettings({ pollIntervalSec: 45 }).pollIntervalSec, 120);
    assert.equal(sanitizeSettings({ pollIntervalSec: 300 }).pollIntervalSec, 300);
  });

  it('clamps widgetPosition, widgetSize, and popoverWidth to UI_LIMITS', () => {
    const s = sanitizeSettings({
      widgetPosition: { rx: -0.5, ry: 2.3 },
      widgetSize: { width: 50, height: 999 },
      popoverWidth: 100,
    });
    assert.deepEqual(s.widgetPosition, { rx: 0, ry: 1 });
    assert.deepEqual(s.widgetSize, {
      width: UI_LIMITS.hudMinWidth,
      height: UI_LIMITS.hudMaxHeight,
    });
    assert.equal(s.popoverWidth, UI_LIMITS.popoverMinWidth);

    const sMax = sanitizeSettings({
      widgetSize: { width: 999, height: 10 },
      popoverWidth: 999,
    });
    assert.deepEqual(sMax.widgetSize, {
      width: UI_LIMITS.hudMaxWidth,
      height: UI_LIMITS.hudMinHeight,
    });
    assert.equal(sMax.popoverWidth, UI_LIMITS.popoverMaxWidth);
  });

  it('round-trips settings atomically on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-usage-settings-'));
    try {
      const p = join(dir, 'settings.json');
      const custom = sanitizeSettings({
        widgetEnabled: false,
        displayMode: 'used',
        resetFormat: 'date',
        barStyle: 'mono',
        pollIntervalSec: 600,
        popoverWidth: 300,
      });
      saveSettings(p, custom);
      const loaded = loadSettings(p);
      assert.deepEqual(loaded, custom);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
