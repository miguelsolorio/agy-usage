import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  aggregateWindow,
  computePacing,
  createTranscriptReader,
  formatModelLabel,
} from '../lib/insights.mjs';

describe('formatModelLabel', () => {
  it('formats versioned and codename model IDs cleanly', () => {
    assert.equal(formatModelLabel('claude-opus-5-5-high'), 'Claude Opus 5.5 High');
    assert.equal(formatModelLabel('gpt-5-2-xhigh'), 'GPT 5.2 XHigh');
    assert.equal(formatModelLabel('gemini-4-neon-high'), 'Gemini Neon High');
    assert.equal(formatModelLabel('gemini-4-hydrogen-tiered-high'), 'Gemini Hydrogen High');
    assert.equal(formatModelLabel('gemini-4-pro'), 'Gemini 4 Pro');
    assert.equal(formatModelLabel('gemini-3-flash'), 'Gemini 3 Flash');
    assert.equal(formatModelLabel('gemini-4-tiered-flash'), 'Gemini 4 Flash');
  });
});

describe('createTranscriptReader (byte-offset tail read + UTF-8 safety + pruning)', () => {
  it('handles multi-byte UTF-8 characters split across writes without corruption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-usage-transcript-'));
    try {
      const p = join(dir, 'transcript.jsonl');
      const nowMs = Date.parse('2026-12-19T12:00:00Z');
      const cutoffMs = nowMs - 7 * 86400000;

      const line1 = JSON.stringify({
        created_at: '2026-12-19T11:00:00Z',
        model: 'claude-opus-5-5-high',
        input_tokens: 100,
        output_tokens: 20,
        cache_read_tokens: 400,
      }) + '\n';
      const line2 = JSON.stringify({
        created_at: '2026-12-19T11:05:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 200,
        output_tokens: 50,
        cache_read_tokens: 800,
        note: '🚀🔥日本語',
      }) + '\n';

      // Split line2 right in the middle of the 4-byte '🚀' UTF-8 sequence
      const line2Buf = Buffer.from(line2, 'utf-8');
      const emojiByteIdx = line2Buf.indexOf(Buffer.from('🚀', 'utf-8'));
      const firstPart = Buffer.concat([Buffer.from(line1, 'utf-8'), line2Buf.subarray(0, emojiByteIdx + 2)]);
      const secondPart = line2Buf.subarray(emojiByteIdx + 2);

      writeFileSync(p, firstPart);
      const reader = createTranscriptReader();

      const steps1 = await reader.readTranscriptSteps(p, cutoffMs);
      assert.equal(steps1.length, 1);
      assert.equal(steps1[0].model, 'claude-opus-5-5-high');

      // Append remaining bytes of line2
      appendFileSync(p, secondPart);
      const steps2 = await reader.readTranscriptSteps(p, cutoffMs);
      assert.equal(steps2.length, 2);
      assert.equal(steps2[1].model, 'gemini-4-neon-high');
      assert.equal(steps2[1].inTok, 200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes expired steps older than cutoff on incremental tail reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-usage-prune-'));
    try {
      const p = join(dir, 'transcript.jsonl');
      const t0 = Date.parse('2026-12-10T12:00:00Z');
      const t1 = Date.parse('2026-12-19T12:00:00Z');

      writeFileSync(
        p,
        JSON.stringify({ created_at: new Date(t0).toISOString(), model: 'gemini-4-neon-high', input_tokens: 10, output_tokens: 5 }) + '\n'
      );

      const reader = createTranscriptReader();
      // Initially within 7d of t0
      const initial = await reader.readTranscriptSteps(p, t0 - 1000);
      assert.equal(initial.length, 1);

      // Now 9 days later, append a fresh line
      appendFileSync(
        p,
        JSON.stringify({ created_at: new Date(t1).toISOString(), model: 'claude-opus-5-5-high', input_tokens: 50, output_tokens: 10 }) + '\n'
      );
      const updated = await reader.readTranscriptSteps(p, t1 - 7 * 86400000);
      assert.equal(updated.length, 1);
      assert.equal(updated[0].model, 'claude-opus-5-5-high');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('aggregateWindow', () => {
  it('reconciles bucket sums, header totals, cache hit %, and model shares', () => {
    const nowMs = Date.parse('2026-12-19T15:30:00Z');
    const steps = [
      { tsMs: Date.parse('2026-12-19T15:10:00Z'), model: 'claude-opus-5-5-high', inTok: 1000, outTok: 200, cacheTok: 3000 },
      { tsMs: Date.parse('2026-12-19T14:15:00Z'), model: 'gemini-4-neon-high', inTok: 600, outTok: 200, cacheTok: 1400 },
      // Outside 24h window
      { tsMs: Date.parse('2026-12-17T10:00:00Z'), model: 'gemini-4-neon-high', inTok: 5000, outTok: 500, cacheTok: 0 },
    ];

    const w24 = aggregateWindow(steps, nowMs, '24h');
    assert.equal(w24.totalTurns, 2);
    assert.equal(w24.freshTokens, 2000);
    // cacheHit = (3000+1400) / (1000+600+3000+1400) = 4400 / 6000 = 73.3%
    assert.equal(w24.cacheHitPct, 73.3);
    assert.equal(w24.buckets.reduce((a, b) => a + b.fresh, 0), w24.freshTokens);
    assert.equal(w24.buckets.reduce((a, b) => a + b.turns, 0), w24.totalTurns);
    assert.equal(w24.models[0].label, 'Claude Opus 5.5 High');
    assert.equal(w24.models[0].sharePct, 60);
  });
});

describe('computePacing', () => {
  it('computes exhaustionTime ETA when over pace and projected to exhaust early', () => {
    const nowMs = Date.parse('2026-12-19T12:00:00Z');
    // Reset in 5 days -> 2 days elapsed out of 7 (28.57% of week), 60% used -> projected used = 210%
    const resetIso = new Date(nowMs + 5 * 86400000).toISOString();
    const pacing = computePacing(
      {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                window: 'weekly',
                used_fraction: 0.6,
                remaining_fraction: 0.4,
                reset_time: resetIso,
              },
            ],
          },
        ],
      },
      nowMs
    );
    assert.equal(pacing.length, 1);
    assert.equal(pacing[0].status, 'over');
    assert.ok(pacing[0].projectedRemAtReset < 0);
    assert.ok(pacing[0].exhaustionTime, 'expected an exhaustionTime ISO string');
    const etaMs = Date.parse(pacing[0].exhaustionTime);
    // 0.4 remaining at 0.6 / 2d = 0.3/day -> 1.333 days from now
    const expectedMs = nowMs + (0.4 / 0.3) * 86400000;
    assert.ok(Math.abs(etaMs - expectedMs) < 1000);
  });
});
