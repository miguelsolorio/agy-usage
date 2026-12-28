import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function isExecutable(p) {
  if (!p) return false;
  try {
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinary(env = process.env, home = homedir()) {
  const candidates = [
    env.AGY_BIN,
    join(home, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    join(home, '.gemini', 'antigravity', 'bin', 'agy'),
  ].filter(Boolean);

  for (const c of candidates) {
    if (isExecutable(c)) return c;
  }
  return 'agy';
}

export function parseModelsFromDescription(desc) {
  if (typeof desc !== 'string') return [];
  const m = desc.match(/Models within this group:\s*(.+)$/i);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function bucketWindowRank(window) {
  if (window === '5h') return 0;
  if (window === 'weekly') return 1;
  return 2;
}

export function sortBuckets(buckets) {
  return [...(buckets || [])]
    .map((bucket, idx) => ({ bucket, idx }))
    .sort((a, b) => {
      const diff = bucketWindowRank(a.bucket?.window) - bucketWindowRank(b.bucket?.window);
      return diff !== 0 ? diff : a.idx - b.idx;
    })
    .map(({ bucket }) => bucket);
}

export function normalizeUsageResponse(raw) {
  const data = raw?.command?.data || raw?.data || null;
  if (!data || !Array.isArray(data.groups)) {
    throw new Error('Unexpected response format from `agy usage --json`');
  }
  const groups = data.groups.map((g, gi) => {
    const models = parseModelsFromDescription(g.description);
    const buckets = sortBuckets(
      (g.buckets || []).map((b, bi) => {
        const rem = typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
          ? Math.max(0, Math.min(1, b.remaining_fraction))
          : 0;
        const used = Math.max(0, Math.min(1, 1 - rem));
        return {
          id: b.id || `group-${gi}-bucket-${bi}`,
          name: b.name || (b.window === 'weekly' ? 'Weekly Limit Remaining' : 'Five Hour Limit Remaining'),
          description: b.description || '',
          window: b.window || 'unknown',
          remaining_fraction: rem,
          used_fraction: used,
          remaining_pct: Math.round(rem * 100),
          used_pct: Math.round(used * 100),
          reset_time: b.reset_time || null,
        };
      })
    );
    return {
      name: g.name || `Group ${gi + 1}`,
      description: g.description || '',
      models,
      buckets,
    };
  });

  return {
    description: data.description || '',
    groups,
    rawText: typeof raw?.response === 'string' ? raw.response : '',
  };
}

export function isRateLimitError(msg) {
  return /\b429\b|rate.?limit|too many|resource.?exhausted/i.test(String(msg || ''));
}

export function fetchAgyUsage(agyBin, env = process.env, home = homedir()) {
  return new Promise((resolve, reject) => {
    const extraPaths = [
      join(home, '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      join(home, '.gemini', 'antigravity', 'bin'),
    ];
    const currentPath = env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin';
    const childEnv = {
      ...env,
      PATH: [...extraPaths, currentPath].join(':'),
    };
    execFile(
      agyBin,
      ['usage', '--json'],
      { timeout: 15000, maxBuffer: 1024 * 1024, env: childEnv },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message || '').trim().split('\n')[0];
          reject(new Error(`agy usage failed: ${detail}`));
          return;
        }
        try {
          const text = String(stdout || '').trim();
          const firstBrace = text.indexOf('{');
          const jsonStr = firstBrace >= 0 ? text.slice(firstBrace) : text;
          const parsed = JSON.parse(jsonStr);
          if (parsed.status && parsed.status !== 'SUCCESS') {
            reject(new Error(parsed.error || `agy usage returned status ${parsed.status}`));
            return;
          }
          resolve(normalizeUsageResponse(parsed));
        } catch (parseErr) {
          reject(new Error(`Failed to parse agy usage JSON: ${parseErr.message}`));
        }
      }
    );
  });
}
