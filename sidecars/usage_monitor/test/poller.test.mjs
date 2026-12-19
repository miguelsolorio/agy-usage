import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MIN_REFRESH_COOLDOWN_MS, RATE_LIMIT_MIN_BACKOFF_MS } from '../lib/constants.mjs';
import { createPoller } from '../lib/poller.mjs';

describe('createPoller', () => {
  it('enforces cooldown even when the initial boot fetch fails', async () => {
    let clock = 1_000_000;
    let calls = 0;

    const poller = createPoller({
      fetchUsage: async () => {
        calls += 1;
        throw new Error('network down');
      },
      getSettings: () => ({ pollIntervalSec: 120 }),
      isHudActive: () => false,
      now: () => clock,
      random: () => 0.5,
    });

    await poller.refreshUsage({ source: 'boot' });
    assert.equal(calls, 1);
    assert.equal(poller.state.usage, null);

    // Immediate manual retry within 15s cooldown should be blocked
    clock += 2000;
    await poller.refreshUsage({ source: 'manual' });
    assert.equal(calls, 1);
    assert.ok(poller.getThrottleMeta().cooldownMs > 0);

    // After cooldown expires, manual retry on a non-429 error is allowed
    clock += MIN_REFRESH_COOLDOWN_MS;
    await poller.refreshUsage({ source: 'manual' });
    assert.equal(calls, 2);

    poller.stop();
  });

  it('enforces 429 rate-limit backoff even on manual refresh clicks', async () => {
    let clock = 1_000_000;
    let calls = 0;

    const poller = createPoller({
      fetchUsage: async () => {
        calls += 1;
        throw new Error('agy usage failed: HTTP 429 Too Many Requests');
      },
      getSettings: () => ({ pollIntervalSec: 120 }),
      isHudActive: () => false,
      now: () => clock,
      random: () => 0.5,
    });

    await poller.refreshUsage({ source: 'boot' });
    assert.equal(calls, 1);
    assert.equal(poller.state.lastErrorWasRateLimit, true);
    assert.equal(poller.getThrottleMeta().rateLimited, true);
    assert.ok(poller.getThrottleMeta().backoffMs >= RATE_LIMIT_MIN_BACKOFF_MS);

    // 30s later (past normal 15s cooldown, still inside 5m 429 backoff): manual click must still be blocked
    clock += 30_000;
    await poller.refreshUsage({ source: 'manual' });
    assert.equal(calls, 1);

    // After full 5m rate-limit backoff passes: manual retry succeeds
    clock += RATE_LIMIT_MIN_BACKOFF_MS;
    await poller.refreshUsage({ source: 'manual' });
    assert.equal(calls, 2);

    poller.stop();
  });

  it('coalesces concurrent refresh requests into a single in-flight fetch', async () => {
    let clock = 1_000_000;
    let calls = 0;
    let resolveFetch;

    const poller = createPoller({
      fetchUsage: () => {
        calls += 1;
        return new Promise((r) => {
          resolveFetch = r;
        });
      },
      getSettings: () => ({ pollIntervalSec: 120 }),
      isHudActive: () => false,
      now: () => clock,
      random: () => 0.5,
    });

    const p1 = poller.refreshUsage({ source: 'boot' });
    const p2 = poller.refreshUsage({ source: 'manual' });
    assert.equal(calls, 1);

    resolveFetch({ description: '', groups: [], rawText: '' });
    await Promise.all([p1, p2]);
    assert.equal(calls, 1);
    assert.ok(poller.state.usage);

    poller.stop();
  });
});
