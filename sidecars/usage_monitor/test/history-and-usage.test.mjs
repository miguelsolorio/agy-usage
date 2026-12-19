import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { computeBurnRates, downsampleHistory } from '../lib/history.mjs';
import { isLoopbackHost, isLoopbackOrigin } from '../lib/server.mjs';
import { isRateLimitError, normalizeUsageResponse } from '../lib/usage.mjs';

describe('computeBurnRates', () => {
  it('computes hourly burn rate and ETA over monotonically decreasing points', () => {
    const base = Date.parse('2026-12-19T10:00:00Z');
    const history = [
      { ts: new Date(base).toISOString(), buckets: { 'gemini-weekly': 0.8 } },
      { ts: new Date(base + 2 * 3600000).toISOString(), buckets: { 'gemini-weekly': 0.7 } },
    ];
    const rates = computeBurnRates(history);
    assert.equal(rates['gemini-weekly'].pctPerHour, 5);
    assert.equal(rates['gemini-weekly'].hoursUntilEmpty, 14);
    assert.equal(rates['gemini-weekly'].windowHours, 2);
  });

  it('stops lookback across a quota reset jump', () => {
    const base = Date.parse('2026-12-19T10:00:00Z');
    const history = [
      { ts: new Date(base).toISOString(), buckets: { 'gemini-5h': 0.1 } },
      // Reset happened here back to 1.0
      { ts: new Date(base + 1 * 3600000).toISOString(), buckets: { 'gemini-5h': 1.0 } },
      { ts: new Date(base + 2 * 3600000).toISOString(), buckets: { 'gemini-5h': 0.9 } },
    ];
    const rates = computeBurnRates(history);
    assert.equal(rates['gemini-5h'].pctPerHour, 10);
    assert.equal(rates['gemini-5h'].windowHours, 1);
  });
});

describe('downsampleHistory', () => {
  it('preserves first and last points and caps count', () => {
    const entries = Array.from({ length: 500 }, (_, i) => ({ i }));
    const out = downsampleHistory(entries, 50);
    assert.equal(out.length, 50);
    assert.equal(out[0].i, 0);
    assert.equal(out[out.length - 1].i, 499);
  });
});

describe('normalizeUsageResponse & rate-limit detection', () => {
  it('clamps fractions, parses model list, and fills missing fields', () => {
    const norm = normalizeUsageResponse({
      command: {
        data: {
          description: 'Account quota',
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini Neon, Gemini Carbon',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-26T00:00:00Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 1.4 },
              ],
            },
          ],
        },
      },
    });
    assert.equal(norm.groups.length, 1);
    assert.deepEqual(norm.groups[0].models, ['Gemini Neon', 'Gemini Carbon']);
    assert.equal(norm.groups[0].buckets[0].remaining_pct, 75);
    assert.equal(norm.groups[0].buckets[0].used_pct, 25);
    assert.equal(norm.groups[0].buckets[1].remaining_fraction, 1);
    assert.equal(norm.groups[0].buckets[1].used_fraction, 0);
  });

  it('detects HTTP 429 and resource exhausted errors', () => {
    assert.equal(isRateLimitError('HTTP 429 Too Many Requests'), true);
    assert.equal(isRateLimitError('RESOURCE_EXHAUSTED: quota'), true);
    assert.equal(isRateLimitError('ECONNRESET'), false);
  });
});

describe('loopback origin and host validation', () => {
  it('accepts IPv4, localhost, and IPv6 loopback origins and hosts', () => {
    assert.equal(isLoopbackOrigin('http://127.0.0.1:4321'), true);
    assert.equal(isLoopbackOrigin('http://localhost:4321'), true);
    assert.equal(isLoopbackOrigin('http://[::1]:4321'), true);
    assert.equal(isLoopbackOrigin('https://evil.example'), false);

    assert.equal(isLoopbackHost('127.0.0.1:8080'), true);
    assert.equal(isLoopbackHost('localhost:8080'), true);
    assert.equal(isLoopbackHost('[::1]:8080'), true);
    assert.equal(isLoopbackHost('rebind.attacker.com:8080'), false);
  });
});
