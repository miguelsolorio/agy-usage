import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createDefaultSettings, UI_LIMITS, VALID_POLL_SECONDS } from './constants.mjs';

export function sanitizeSettings(raw, platform = process.platform) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const next = createDefaultSettings(platform);

  if ('widgetEnabled' in input) {
    next.widgetEnabled = Boolean(input.widgetEnabled);
  }
  next.displayMode = input.displayMode === 'used' ? 'used' : 'remaining';
  next.resetFormat = input.resetFormat === 'date' ? 'date' : 'relative';
  next.barStyle = input.barStyle === 'mono' ? 'mono' : 'classic';
  next.primaryBucketId =
    typeof input.primaryBucketId === 'string' && input.primaryBucketId.trim()
      ? input.primaryBucketId.trim()
      : next.primaryBucketId;

  const poll = Number(input.pollIntervalSec);
  // Migrate legacy 30s setting safely to 60s minimum
  next.pollIntervalSec = VALID_POLL_SECONDS.has(poll) ? poll : poll === 30 ? 60 : 120;

  if (
    input.widgetPosition &&
    typeof input.widgetPosition === 'object' &&
    Number.isFinite(Number(input.widgetPosition.rx)) &&
    Number.isFinite(Number(input.widgetPosition.ry))
  ) {
    next.widgetPosition = {
      rx: Math.max(0, Math.min(1, Number(input.widgetPosition.rx))),
      ry: Math.max(0, Math.min(1, Number(input.widgetPosition.ry))),
    };
  } else {
    next.widgetPosition = null;
  }

  if (
    input.widgetSize &&
    typeof input.widgetSize === 'object' &&
    Number.isFinite(Number(input.widgetSize.width)) &&
    Number.isFinite(Number(input.widgetSize.height))
  ) {
    next.widgetSize = {
      width: Math.max(
        UI_LIMITS.hudMinWidth,
        Math.min(UI_LIMITS.hudMaxWidth, Math.round(Number(input.widgetSize.width)))
      ),
      height: Math.max(
        UI_LIMITS.hudMinHeight,
        Math.min(UI_LIMITS.hudMaxHeight, Math.round(Number(input.widgetSize.height)))
      ),
    };
  } else {
    next.widgetSize = null;
  }

  if (
    input.popoverWidth !== null &&
    input.popoverWidth !== undefined &&
    Number.isFinite(Number(input.popoverWidth))
  ) {
    next.popoverWidth = Math.max(
      UI_LIMITS.popoverMinWidth,
      Math.min(UI_LIMITS.popoverMaxWidth, Math.round(Number(input.popoverWidth)))
    );
  } else {
    next.popoverWidth = null;
  }

  return next;
}

export function loadSettings(settingsPath, platform = process.platform) {
  const defaults = createDefaultSettings(platform);
  try {
    if (!existsSync(settingsPath)) return defaults;
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    return sanitizeSettings(
      { ...defaults, ...(parsed && typeof parsed === 'object' ? parsed : {}) },
      platform
    );
  } catch {
    return defaults;
  }
}

export function saveSettings(settingsPath, next) {
  try {
    const tmp = `${settingsPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf-8');
    renameSync(tmp, settingsPath);
  } catch (err) {
    console.error('[agy-usage] failed to save settings:', err.message);
  }
}
