import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { computeFileSha1, createWidgetSupervisor } from '../lib/widget.mjs';

describe('createWidgetSupervisor binary resolution', () => {
  it('prefers bundled executable binary when present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-widget-bin-'));
    try {
      const bin = join(dir, 'agy-usage-widget');
      writeFileSync(bin, '#!/bin/sh\nexit 0\n');
      chmodSync(bin, 0o755);

      const sup = createWidgetSupervisor({
        widgetBin: bin,
        dataDir: dir,
        platform: 'darwin',
        env: {},
        getSettings: () => ({ widgetEnabled: true }),
        getStatePayload: () => ({}),
      });
      assert.equal(sup.canRun(), true);
      assert.equal(sup.resolveExistingBinary(), bin);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses cached compiled binary in dataDir when source SHA-1 matches and invalidates when source changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-widget-cache-'));
    try {
      const src = join(dir, 'UsageWidget.swift');
      const dataDir = join(dir, 'data');
      const cachedDir = join(dataDir, 'bin');
      mkdirSync(cachedDir, { recursive: true });

      writeFileSync(src, '// swift v1\n');
      const cachedBin = join(cachedDir, 'agy-usage-widget');
      const cachedSha = join(cachedDir, 'agy-usage-widget.sha1');
      writeFileSync(cachedBin, '#!/bin/sh\nexit 0\n');
      chmodSync(cachedBin, 0o755);
      writeFileSync(cachedSha, computeFileSha1(src) + '\n');

      const sup = createWidgetSupervisor({
        widgetBin: join(dir, 'nonexistent-bin'),
        widgetSrc: src,
        dataDir,
        platform: 'darwin',
        env: {},
        getSettings: () => ({ widgetEnabled: true }),
        getStatePayload: () => ({}),
      });

      assert.equal(sup.canRun(), true);
      assert.equal(sup.resolveExistingBinary(), cachedBin);

      // Update Swift source -> cached binary hash no longer matches, triggers recompile on start
      writeFileSync(src, '// swift v2\n');
      assert.equal(sup.resolveExistingBinary(), null);
      assert.equal(sup.canRun(), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports canRun() = false on non-darwin platforms', () => {
    const sup = createWidgetSupervisor({
      widgetBin: '/bin/echo',
      platform: 'linux',
      env: {},
      getSettings: () => ({ widgetEnabled: true }),
      getStatePayload: () => ({}),
    });
    assert.equal(sup.canRun(), false);
  });
});
