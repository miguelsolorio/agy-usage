import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  HISTORY_COMPACT_HYSTERESIS,
  MAX_HISTORY_POINTS,
  MIN_HISTORY_INTERVAL_MS,
  SEVEN_DAYS_MS,
} from './constants.mjs';

export function rewriteHistory(historyPath, entries) {
  try {
    const tmp = `${historyPath}.tmp`;
    const body = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
    writeFileSync(tmp, body, 'utf-8');
    renameSync(tmp, historyPath);
  } catch (err) {
    console.error('[agy-usage] failed to rewrite history:', err.message);
  }
}

export function loadHistory(historyPath, nowMs = Date.now()) {
  try {
    if (!existsSync(historyPath)) return [];
    const cutoff = nowMs - SEVEN_DAYS_MS;
    const lines = readFileSync(historyPath, 'utf-8').split('\n');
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
      rewriteHistory(historyPath, trimmed);
    }
    return trimmed;
  } catch {
    return [];
  }
}

export function recordHistory(historyPath, history, usageData, nowMs = Date.now()) {
  if (!usageData || !Array.isArray(usageData.groups)) return history;
  const buckets = {};
  for (const g of usageData.groups) {
    for (const b of g.buckets || []) {
      if (b.id && typeof b.remaining_fraction === 'number') {
        buckets[b.id] = Number(b.remaining_fraction.toFixed(5));
      }
    }
  }
  if (!Object.keys(buckets).length) return history;

  const prev = history[history.length - 1];
  const changed =
    !prev ||
    Object.keys(buckets).some(
      (id) => Math.abs((prev.buckets?.[id] ?? -1) - buckets[id]) >= 0.002
    );
  const due = !prev || nowMs - Date.parse(prev.ts) >= MIN_HISTORY_INTERVAL_MS;

  if (!changed && !due) return history;

  const entry = { ts: new Date(nowMs).toISOString(), buckets };
  history.push(entry);
  try {
    appendFileSync(historyPath, JSON.stringify(entry) + '\n', 'utf-8');
  } catch (err) {
    console.error('[agy-usage] failed to append history:', err.message);
  }
  // Hysteresis avoids rewriting the full file on every append at the cap
  if (history.length > MAX_HISTORY_POINTS + HISTORY_COMPACT_HYSTERESIS) {
    const cutoff = nowMs - SEVEN_DAYS_MS;
    const compacted = history.filter((e) => Date.parse(e.ts) >= cutoff).slice(-MAX_HISTORY_POINTS);
    rewriteHistory(historyPath, compacted);
    return compacted;
  }
  return history;
}

export function downsampleHistory(entries, maxPoints = 240) {
  if (entries.length <= maxPoints) return entries;
  const out = [];
  const step = (entries.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    out.push(entries[Math.round(i * step)]);
  }
  return out;
}

export function computeBurnRates(history) {
  const rates = {};
  if (!Array.isArray(history) || history.length < 2) return rates;
  const latest = history[history.length - 1];
  const latestMs = Date.parse(latest.ts);
  if (!Number.isFinite(latestMs)) return rates;

  const lookbackMs = 24 * 60 * 60 * 1000;
  for (const [id, curVal] of Object.entries(latest.buckets || {})) {
    if (typeof curVal !== 'number') continue;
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
