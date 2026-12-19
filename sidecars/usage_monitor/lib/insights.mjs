import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { INSIGHTS_TTL_MS, SEVEN_DAYS_MS } from './constants.mjs';

/**
 * Formats raw model identifiers into readable display labels:
 * - `claude-opus-5-5-high` -> `Claude Opus 5.5 High`
 * - `gpt-5-2-xhigh` -> `GPT 5.2 XHigh`
 * - `gemini-4-neon-high` -> `Gemini Neon High`
 * - `gemini-4-hydrogen-tiered-high` -> `Gemini Hydrogen High`
 * - `gemini-4-pro` -> `Gemini 4 Pro`
 * - `gemini-3-flash` -> `Gemini 3 Flash`
 */
export function formatModelLabel(raw) {
  const s = String(raw || 'unknown').trim();
  const normalized = s
    .replace(/-tiered(?=-|$)/gi, '')
    .replace(/^gemini-4-(?=(?:neon|carbon|hydrogen|helium)\b)/i, 'Gemini ')
    .replace(/^gemini-/i, 'Gemini ')
    .replace(/(?<=\d)-(?=\d)/g, '.')
    .replace(/-/g, ' ');

  return normalized
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      if (/^(gpt|o\d)$/i.test(w)) return w.toUpperCase();
      if (/^xhigh$/i.test(w)) return 'XHigh';
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(' ');
}

/**
 * Parses complete newline-delimited JSON transcript lines from a UTF-8 Buffer
 * and returns the trailing incomplete line as raw bytes (avoiding multi-byte UTF-8 splits).
 */
export function parseTranscriptBuffer(buf, cutoffMs, outSteps) {
  const lastNl = buf.lastIndexOf(0x0a); // '\n'
  if (lastNl < 0) {
    return buf;
  }
  const completeText = buf.subarray(0, lastNl).toString('utf-8');
  const trailing = buf.subarray(lastNl + 1);
  const lines = completeText.split('\n');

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
  return Buffer.from(trailing);
}

export function createTranscriptReader() {
  // filePath -> { ino, mtimeMs, size, readOffset, steps }
  // `readOffset` is the exact byte offset immediately after the last complete '\n' processed,
  // so tail reads never split a multi-byte UTF-8 character across chunks.
  const cache = new Map();

  async function readTranscriptSteps(filePath, cutoffMs) {
    let st;
    try {
      st = await stat(filePath);
    } catch {
      cache.delete(filePath);
      return [];
    }
    if (!st.isFile() || st.mtimeMs < cutoffMs) {
      cache.delete(filePath);
      return [];
    }

    const hit = cache.get(filePath);
    if (hit && hit.ino === st.ino && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return hit.steps;
    }

    // Incremental tail read from the exact last complete-newline byte offset
    if (hit && hit.ino === st.ino && st.size >= hit.readOffset && st.size >= hit.size) {
      const deltaBytes = st.size - hit.readOffset;
      if (deltaBytes === 0) {
        hit.mtimeMs = st.mtimeMs;
        hit.size = st.size;
        return hit.steps;
      }
      try {
        const fh = await open(filePath, 'r');
        try {
          const buf = Buffer.allocUnsafe(deltaBytes);
          const { bytesRead } = await fh.read(buf, 0, deltaBytes, hit.readOffset);
          const slice = buf.subarray(0, bytesRead);
          const trailing = parseTranscriptBuffer(slice, cutoffMs, hit.steps);
          hit.readOffset = hit.readOffset + bytesRead - trailing.length;
          hit.mtimeMs = st.mtimeMs;
          hit.size = st.size;
          // Prune expired steps from long-lived transcripts
          if (hit.steps.length > 0 && hit.steps[0].tsMs < cutoffMs) {
            hit.steps = hit.steps.filter((s) => s.tsMs >= cutoffMs);
          }
          return hit.steps;
        } finally {
          await fh.close();
        }
      } catch {
        // fall through to full read
      }
    }

    // Full read (first visit or file shrunk/replaced)
    const steps = [];
    let readOffset = 0;
    try {
      const rawBuf = await readFile(filePath);
      const trailing = parseTranscriptBuffer(rawBuf, cutoffMs, steps);
      readOffset = rawBuf.length - trailing.length;
    } catch {
      return [];
    }

    cache.set(filePath, {
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      size: st.size,
      readOffset,
      steps,
    });
    return steps;
  }

  async function collectRecentSteps(brainDir, nowMs = Date.now()) {
    const cutoffMs = nowMs - SEVEN_DAYS_MS;
    const allSteps = [];
    let entries;
    try {
      entries = await readdir(brainDir, { withFileTypes: true });
    } catch {
      return allSteps;
    }

    const seenPaths = new Set();
    const paths = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const p = join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      seenPaths.add(p);
      paths.push(p);
    }

    const perFile = await Promise.all(paths.map((p) => readTranscriptSteps(p, cutoffMs)));
    for (const steps of perFile) {
      for (const s of steps) {
        if (s.tsMs >= cutoffMs) allSteps.push(s);
      }
    }

    for (const k of cache.keys()) {
      if (!seenPaths.has(k)) cache.delete(k);
    }
    return allSteps;
  }

  return { readTranscriptSteps, collectRecentSteps, cache };
}

export function aggregateWindow(steps, nowMs, kind) {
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

export function computePacing(usageData, nowMs = Date.now()) {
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
    let exhaustionTime = null;
    if (elapsedFrac >= 0.03) {
      const projectedUsed = usedFrac / elapsedFrac;
      projectedRemAtReset = Math.round((1 - projectedUsed) * 100);
      if (projectedRemAtReset < 0 && usedFrac > 0 && weekly.remaining_fraction > 0) {
        const msPerFrac = elapsedMs / usedFrac;
        const msToEmpty = weekly.remaining_fraction * msPerFrac;
        const etaMs = nowMs + msToEmpty;
        if (Number.isFinite(etaMs) && etaMs < resetMs) {
          exhaustionTime = new Date(etaMs).toISOString();
        }
      }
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
      exhaustionTime,
      hoursLeft: Number((remainMs / 3600000).toFixed(1)),
      resetTime: weekly.reset_time,
    });
  }
  return out;
}

export function createInsightsCollector(brainDir) {
  const reader = createTranscriptReader();
  let cache = { at: 0, value: null, sig: '' };
  let inflight = null;

  async function getInsights(usageData, nowMs = Date.now()) {
    if (!cache.value || nowMs - cache.at >= INSIGHTS_TTL_MS) {
      if (!inflight) {
        inflight = (async () => {
          const steps = await reader.collectRecentSteps(brainDir, nowMs);
          const windows = {
            '24h': aggregateWindow(steps, nowMs, '24h'),
            '7d': aggregateWindow(steps, nowMs, '7d'),
          };
          const sig = `${windows['24h'].totalTurns}:${windows['24h'].freshTokens}:${windows['7d'].totalTurns}:${windows['7d'].freshTokens}`;
          cache = { at: nowMs, value: { windows }, sig };
        })().finally(() => {
          inflight = null;
        });
      }
      await inflight;
    }

    return {
      insights: {
        pacing: computePacing(usageData, nowMs),
        windows: cache.value.windows,
      },
      insightsSig: cache.sig,
    };
  }

  return { getInsights };
}
