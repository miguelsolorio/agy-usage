/*
 * Antigravity Usage — Telemetry Ledger + High-Density Insights frontend.
 */
(() => {
  const UI_POLL_MS = 10000;
  const $ = (id) => document.getElementById(id);

  let latestPayload = null;
  let latestTag = null;
  let fetching = false;
  let pendingForceRefresh = false;
  let requestSeq = 0;
  let cooldownUntilMs = 0;
  let rateLimited = false;
  let settingsOpen = false;
  let rawOpen = false;
  let activeRange = '7d';      // '24h' | '7d'
  let activityMetric = 'fresh'; // 'fresh' | 'turns'
  let hoveredBarIdx = null;
  let hoveredModelId = null;
  const expandedRows = new Set();

  const SERIES_COLORS = ['var(--s0)', 'var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--s5)'];
  const forcedTheme = new URLSearchParams(location.search).get('theme');

  // ---------- Host theme sync ----------
  function syncScheme() {
    if (forcedTheme === 'dark' || forcedTheme === 'light') {
      document.documentElement.dataset.theme = forcedTheme;
      const root = document.documentElement.style;
      if (forcedTheme === 'dark') {
        root.setProperty('--background', '#111317');
        root.setProperty('--card', '#171a20');
        root.setProperty('--secondary', '#22262f');
        root.setProperty('--muted', '#1c2028');
        root.setProperty('--foreground', '#edf0f4');
        root.setProperty('--secondary-foreground', '#c6ccd5');
        root.setProperty('--muted-foreground', '#8a929e');
        root.setProperty('--border', 'rgba(255, 255, 255, 0.085)');
      }
      return;
    }
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f6f7f9)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncScheme();
  new MutationObserver(() => syncScheme()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- Networking ----------
  async function apiFetch(path, opts = {}) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, opts);
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res.json();
  }

  function formatCooldownShort(sec) {
    if (sec >= 60) {
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return s > 0 ? `${m}m ${s}s` : `${m}m`;
    }
    return `${sec}s`;
  }

  function syncRefreshButton() {
    const btn = $('refresh-btn');
    if (!btn) return;
    const remSec = Math.max(0, Math.ceil((cooldownUntilMs - Date.now()) / 1000));
    const isRefreshing = Boolean(fetching || latestPayload?.meta?.refreshing);
    btn.classList.toggle('spinning', isRefreshing);
    btn.disabled = isRefreshing || remSec > 0;
    let label = 'Refresh quota now';
    if (isRefreshing) {
      label = 'Refreshing quota…';
    } else if (remSec > 0) {
      label = rateLimited
        ? `Rate limited — retry in ${formatCooldownShort(remSec)}`
        : `Refresh available in ${formatCooldownShort(remSec)}`;
    }
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }

  function syncMetaUI(meta) {
    if (!meta) return;
    cooldownUntilMs = meta.cooldownMs > 0 ? Date.now() + meta.cooldownMs : 0;
    rateLimited = Boolean(meta.rateLimited);

    $('updated-ago').textContent = meta.refreshing ? 'updating…' : formatCompactAgo(meta.lastUpdated);
    const staleDot = $('stale-dot');
    staleDot.classList.remove('hidden', 'error');
    if (meta.error) {
      staleDot.classList.add('error');
      staleDot.title = meta.error;
    } else if (meta.stale) {
      staleDot.title = 'Stale data';
    } else {
      staleDot.classList.add('hidden');
    }

    showError(meta.error || '');
    syncRefreshButton();
  }

  async function loadUsage(forceRefresh = false) {
    if (fetching) {
      if (forceRefresh) pendingForceRefresh = true;
      return;
    }
    fetching = true;
    const seq = ++requestSeq;
    syncRefreshButton();
    try {
      let data;
      if (forceRefresh) {
        data = await apiFetch('/api/refresh', { method: 'POST' });
      } else {
        const url = latestTag
          ? `/api/usage?since=${encodeURIComponent(latestTag)}`
          : '/api/usage';
        data = await apiFetch(url, { method: 'GET' });
      }
      // Drop stale responses superseded by a newer mutation or refresh
      if (seq !== requestSeq) return;
      if (data?.unchanged && latestPayload) {
        latestPayload.meta = data.meta;
        syncMetaUI(data.meta);
        return;
      }
      latestTag = data?.tag || null;
      latestPayload = data;
      render(latestPayload);
    } catch (err) {
      if (seq === requestSeq) showError(err.message);
    } finally {
      fetching = false;
      syncRefreshButton();
      if (pendingForceRefresh) {
        pendingForceRefresh = false;
        loadUsage(true);
      }
    }
  }

  async function saveSettings(patch) {
    const seq = ++requestSeq;
    try {
      const data = await apiFetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (seq !== requestSeq) return;
      latestTag = data?.tag || null;
      latestPayload = data;
      render(latestPayload);
    } catch (err) {
      showError(`Settings error: ${err.message}`);
    }
  }

  // ---------- Formatters ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  function shortGroupName(name) {
    return String(name || '')
      .replace(/\s+models?$/i, '')
      .replace(/\band\b/i, '&')
      .trim();
  }

  function formatTokens(n) {
    const v = Number(n || 0);
    if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 1e4 ? 0 : 1)}K`;
    return String(Math.round(v));
  }

  function healthClass(rem) {
    const ok = latestPayload?.limits?.healthOk ?? 0.5;
    const warn = latestPayload?.limits?.healthWarn ?? 0.2;
    if (rem > ok) return 'ok';
    if (rem > warn) return 'warn';
    return 'crit';
  }

  function formatCompactCountdown(iso) {
    if (!iso) return '—';
    const ms = Date.parse(iso) - Date.now();
    if (!Number.isFinite(ms)) return '—';
    if (ms <= 0) return 'soon';
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function formatResetShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return `Resets ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
    }
    return `Resets ${d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    })}`;
  }

  function formatEtaShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    }
    return d.toLocaleString(undefined, {
      weekday: 'short',
      hour: 'numeric',
    });
  }

  function formatLocalReset(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  function formatCompactAgo(iso) {
    if (!iso) return '…';
    const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    if (sec < 5) return 'now';
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    return `${Math.floor(min / 60)}h ago`;
  }

  function formatPctExact(frac) {
    const v = Math.max(0, Math.min(100, frac * 100));
    return v === 0 || v === 100 ? `${Math.round(v)}%` : `${v.toFixed(1)}%`;
  }

  function displayFrac(bucket, mode) {
    return mode === 'used' ? bucket.used_fraction : bucket.remaining_fraction;
  }

  function showError(msg) {
    const el = $('error-banner');
    if (!el) return;
    if (msg) {
      el.textContent = msg;
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
    }
  }

  // ---------- Main Render ----------
  function render(payload) {
    if (!payload) return;
    const { usage, settings, history, burnRates, insights, meta } = payload;
    const mode = settings?.displayMode === 'used' ? 'used' : 'remaining';

    syncMetaUI(meta);
    syncSettingsDrawer(usage, settings, meta, payload);

    // Footer HUD pill
    const fBtn = $('footer-hud-btn');
    const fDot = $('footer-hud-dot');
    const fLbl = $('footer-hud-label');
    if (meta?.platform !== 'darwin' || !meta?.widgetAvailable) {
      fBtn.disabled = true;
      fBtn.setAttribute('aria-pressed', 'false');
      fDot.classList.remove('on');
      fLbl.textContent = 'N/A';
    } else {
      fBtn.disabled = false;
      const on = Boolean(settings?.widgetEnabled);
      fBtn.setAttribute('aria-pressed', String(on));
      fDot.classList.toggle('on', on);
      fLbl.textContent = on ? 'On' : 'Off';
    }

    if (!usage) {
      $('loading-view').classList.remove('hidden');
      $('ledger-view').classList.add('hidden');
      $('insights-view').classList.add('hidden');
      return;
    }

    $('loading-view').classList.add('hidden');
    $('ledger-view').classList.remove('hidden');
    $('insights-view').classList.remove('hidden');

    renderLedger(usage, mode, burnRates || {});
    renderInsights(insights, history || [], usage, mode);
  }

  function renderGroupIcon(groupName, accent) {
    const lower = String(groupName || '').toLowerCase();
    if (lower.includes('gemini')) {
      return `
        <span class="group-icons" aria-hidden="true">
          <svg class="group-icon" width="14" height="14" viewBox="0 0 24 24" fill="none">
            <defs>
              <linearGradient id="gem-spark" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#4796E3"/>
                <stop offset="55%" stop-color="#8E75B2"/>
                <stop offset="100%" stop-color="#22D3EE"/>
              </linearGradient>
            </defs>
            <path d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81" fill="url(#gem-spark)"/>
          </svg>
        </span>
      `;
    }
    if (lower.includes('claude') || lower.includes('gpt') || lower.includes('openai')) {
      const icons = [];
      if (lower.includes('claude')) {
        icons.push(`
          <svg class="group-icon" width="13" height="13" viewBox="0 0 24 24" fill="#D97757">
            <path d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/>
          </svg>
        `);
      }
      if (lower.includes('gpt') || lower.includes('openai')) {
        icons.push(`
          <svg class="group-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd">
            <path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/>
          </svg>
        `);
      }
      return `<span class="group-icons" aria-hidden="true">${icons.join('')}</span>`;
    }
    return `<span class="group-accent" style="background:${accent}"></span>`;
  }

  function renderQuotaBar(frac, remFraction, barStyle) {
    const pct = Math.round(frac * 100);
    const h = healthClass(remFraction);
    const monoClass = barStyle === 'mono' ? ' mono' : '';
    return `
      <div class="bar-track" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
        <div class="bar-fill${monoClass} ${h}" style="width:${(frac * 100).toFixed(2)}%"></div>
      </div>
    `;
  }

  function resolveGroupDisplayName(g) {
    const rawName = String(g?.name || '');
    const lower = rawName.toLowerCase();
    if (lower.includes('claude') && lower.includes('gpt')) {
      const models = g?.models || [];
      const hasClaude = models.some((m) => /claude/i.test(m));
      const hasGpt = models.some((m) => /gpt|openai|^o\d/i.test(m));
      if (hasClaude && !hasGpt) return 'Claude';
      if (hasGpt && !hasClaude) return 'GPT';
      return 'Claude & GPT';
    }
    return shortGroupName(rawName);
  }

  // ---------- Telemetry Ledger ----------
  function captureLedgerFocus(ledger) {
    const active = document.activeElement;
    if (!active || !ledger.contains(active)) return null;
    if (active.dataset?.resetKey) return { type: 'reset', key: active.dataset.resetKey };
    if (active.dataset?.rowId) return { type: 'row', key: active.dataset.rowId };
    if (active.dataset?.toggleMode) return { type: 'mode' };
    return null;
  }

  function restoreLedgerFocus(ledger, saved) {
    if (!saved) return;
    let target = null;
    if (saved.type === 'reset') {
      target = [...ledger.querySelectorAll('[data-reset-key]')].find((el) => el.dataset.resetKey === saved.key);
    } else if (saved.type === 'row') {
      target = [...ledger.querySelectorAll('button[data-row-id]')].find((el) => el.dataset.rowId === saved.key);
    } else if (saved.type === 'mode') {
      target = ledger.querySelector('[data-toggle-mode]');
    }
    if (target) target.focus({ preventScroll: true });
  }

  function renderLedger(usage, mode, burnRates) {
    const ledger = $('ledger-view');
    const savedFocus = captureLedgerFocus(ledger);

    ledger.innerHTML = (usage.groups || [])
      .map((g, gi) => {
        const shortName = resolveGroupDisplayName(g);
        const modelCount = (g.models || []).length;
        const accent = SERIES_COLORS[gi % SERIES_COLORS.length];
        const rowsHtml = (g.buckets || [])
          .map((b) => {
            const frac = displayFrac(b, mode);
            const pct = Math.round(frac * 100);
            const barStyle = latestPayload?.settings?.barStyle || 'classic';
            const winLbl = b.window === 'weekly' ? 'Weekly' : b.window === '5h' ? '5h' : b.name;
            const open = expandedRows.has(b.id);
            const exactMain = mode === 'used'
              ? `${formatPctExact(b.used_fraction)} used`
              : `${formatPctExact(b.remaining_fraction)} left`;
            const exactAlt = mode === 'used'
              ? `${formatPctExact(b.remaining_fraction)} left`
              : `${formatPctExact(b.used_fraction)} used`;
            const burn = burnRates[b.id];
            const paceText = burn
              ? `~${burn.pctPerHour}%/h${burn.hoursUntilEmpty !== null ? ` · ~${burn.hoursUntilEmpty}h at pace` : ''}`
              : 'Idle';
            const chipsHtml = (g.models || []).map((m) => `<span class="chip">${esc(m)}</span>`).join('');

            const resetFormat = latestPayload?.settings?.resetFormat === 'date' ? 'date' : 'relative';
            const resetPrefix = 'resets in ';
            const resetLabel = resetFormat === 'date'
              ? `resets ${formatResetShort(b.reset_time).replace(/^Resets\s+/i, '')}`
              : `${resetPrefix}${formatCompactCountdown(b.reset_time)}`;
            return `
              <div class="row-wrap">
                <div class="row-card" data-row-id="${esc(b.id)}">
                  <div class="row-top">
                    <button type="button" class="row-main-btn" data-row-id="${esc(b.id)}" aria-expanded="${open}" aria-label="${esc(`${shortName} ${winLbl}, ${pct}% ${mode === 'used' ? 'used' : 'left'}, toggle details`)}">
                      <span class="row-lbl">${esc(winLbl)}</span>
                    </button>
                    <span class="row-dot" aria-hidden="true">·</span>
                    <button type="button" class="row-reset" data-toggle-reset="1" data-reset-key="${esc(b.id)}" data-countdown-prefix="${esc(resetPrefix)}" data-countdown="${esc(b.reset_time || '')}" title="Click to toggle time left / reset date">${esc(resetLabel)}</button>
                    <span class="row-pct">${pct}%</span>
                    <span class="row-chev" aria-hidden="true">${open ? '▾' : '▸'}</span>
                  </div>
                  ${renderQuotaBar(frac, b.remaining_fraction, barStyle)}
                </div>
                ${open ? `
                  <div class="row-detail">
                    <div class="detail-line">
                      <span><span class="detail-strong">${esc(exactMain)}</span> (${esc(exactAlt)})</span>
                      <span>${esc(paceText)}</span>
                    </div>
                    <div class="detail-line">
                      <span>In <span data-countdown="${esc(b.reset_time || '')}">${esc(formatCompactCountdown(b.reset_time))}</span> · ${esc(formatLocalReset(b.reset_time))}</span>
                    </div>
                    ${chipsHtml ? `<div class="model-chips">${chipsHtml}</div>` : ''}
                  </div>
                ` : ''}
              </div>
            `;
          })
          .join('');

        const rightMeta = gi === 0
          ? `<button type="button" class="mode-inline-btn" data-toggle-mode="1" title="Switch between Remaining and Used">${mode === 'used' ? 'Used' : 'Left'} <span aria-hidden="true">↑↓</span></button>`
          : (modelCount ? `<span class="group-count">${modelCount} ${modelCount === 1 ? 'model' : 'models'}</span>` : '');

        return `
          <section class="group-block">
            <div class="group-hdr">
              <span class="group-title">
                ${renderGroupIcon(shortName, accent)}
                <span>${esc(shortName)}</span>
              </span>
              <span class="group-hdr-right">${rightMeta}</span>
            </div>
            <div class="rows">${rowsHtml}</div>
          </section>
        `;
      })
      .join('');

    restoreLedgerFocus(ledger, savedFocus);
  }

  // ---------- Insights Section ----------
  function renderInsights(insights, history, usage, mode) {
    renderPacing(insights?.pacing || []);
    const win = insights?.windows?.[activeRange] || null;
    renderActivityChart(win);
    renderModelMix(win);
    renderQuotaCurve(history, usage, mode);
  }

  function renderPacing(pacingList) {
    const sec = $('pace-section');
    // Pick the weekly group with highest usage
    const active = pacingList.length
      ? pacingList.reduce((best, cur) => (cur.usedPct > best.usedPct ? cur : best), pacingList[0])
      : null;
    if (!active) {
      sec.classList.add('hidden');
      return;
    }
    sec.classList.remove('hidden');

    const gShort = shortGroupName(active.groupName);
    const sign = active.deltaPct > 0 ? `+${active.deltaPct}%` : `${active.deltaPct}%`;
    const badgeLabel =
      active.status === 'unused'
        ? 'Unused'
        : active.status === 'under'
          ? `Under pace ${sign}`
          : active.status === 'over'
            ? `Over pace ${sign}`
            : `On pace ${sign}`;

    const fillColor =
      active.status === 'over'
        ? 'var(--crit)'
        : active.status === 'under'
          ? 'var(--ok)'
          : 'var(--s0)';

    let projText = '';
    if (active.projectedRemAtReset !== null) {
      if (active.projectedRemAtReset >= 0) {
        projText = `Proj. <strong>~${active.projectedRemAtReset}% left</strong> at reset`;
      } else if (active.exhaustionTime) {
        projText = `Runs out <strong>~${esc(formatEtaShort(active.exhaustionTime))}</strong> at pace`;
      } else {
        projText = `Proj. <strong>exhausted early</strong> at current pace`;
      }
    }

    sec.innerHTML = `
      <div class="insight-hdr">
        <span class="insight-kicker">${esc(gShort)} Weekly Pace</span>
        <span class="pace-badge ${esc(active.status)}">${esc(badgeLabel)}</span>
      </div>
      <div class="pace-track-wrap" title="Bar = quota used (${active.usedPct}%) · Marker = week elapsed (${active.elapsedPct}%)">
        <div class="pace-track">
          <div class="pace-used" style="width:${active.usedPct}%; background:${fillColor}"></div>
          <div class="pace-marker" style="left:${active.elapsedPct}%"></div>
        </div>
      </div>
      <div class="pace-meta">
        <span><strong>${active.usedPct}%</strong> used vs <strong>${active.elapsedPct}%</strong> of week</span>
        <span>${projText}</span>
      </div>
    `;
  }

  function updateActivityReadout(win) {
    const el = $('activity-readout');
    if (!win) {
      el.textContent = '';
      return;
    }
    if (hoveredBarIdx !== null && win.buckets?.[hoveredBarIdx]) {
      const b = win.buckets[hoveredBarIdx];
      el.textContent = `${b.fullLabel} · ${formatTokens(b.fresh)} tok · ${b.turns} turns`;
    } else {
      el.textContent = `${formatTokens(win.freshTokens)} fresh · ${win.totalTurns} turns`;
    }
  }

  function renderActivityChart(win) {
    const wrap = $('activity-chart');
    updateActivityReadout(win);

    if (!win || !win.buckets?.length) {
      wrap.innerHTML = `<div class="chart-empty">No local activity in this window.</div>`;
      return;
    }

    const buckets = win.buckets;
    const vals = buckets.map((b) => (activityMetric === 'turns' ? b.turns : b.fresh));
    const maxVal = Math.max(1, ...vals);
    const hasAny = vals.some((v) => v > 0);

    if (!hasAny) {
      wrap.innerHTML = `<div class="chart-empty">No model turns recorded in the last ${esc(activeRange)}.</div>`;
      return;
    }

    const W = 340;
    const H = 88;
    const padT = 8;
    const padB = 18;
    const plotH = H - padT - padB;
    const n = buckets.length;
    const slotW = W / n;
    const barGap = n > 12 ? 2.5 : 8;
    const barW = Math.max(4, slotW - barGap);

    const gridYs = [0.5, 1.0].map((f) => {
      const y = (padT + plotH * (1 - f)).toFixed(1);
      return `<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="currentColor" stroke-opacity="0.07" stroke-dasharray="2 3"/>`;
    }).join('');

    const bars = buckets.map((b, i) => {
      const v = vals[i];
      const frac = v / maxVal;
      const bh = v > 0 ? Math.max(3, frac * plotH) : 1.5;
      const x = (i * slotW + (slotW - barW) / 2).toFixed(1);
      const y = (padT + plotH - bh).toFixed(1);
      const isActive = hoveredBarIdx === i;
      const fill = v === 0
        ? 'currentColor'
        : isActive
          ? 'var(--primary)'
          : 'var(--s0)';
      const opacity = v === 0 ? 0.1 : (hoveredBarIdx !== null && !isActive ? 0.42 : 0.88);
      const showLbl = n <= 7 || i % 6 === 0 || i === n - 1;
      const lblX = (i * slotW + slotW / 2).toFixed(1);

      return `
        <g class="bar-hit" data-bar-idx="${i}">
          <rect x="${(i * slotW).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent"/>
          <rect class="bar-rect" x="${x}" y="${y}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${fill}" fill-opacity="${opacity}"/>
          ${showLbl ? `<text x="${lblX}" y="${H - 3}" text-anchor="middle" font-size="9" fill="currentColor" opacity="0.5">${esc(b.label)}</text>` : ''}
        </g>
      `;
    }).join('');

    wrap.innerHTML = `
      <svg class="bar-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Activity bar chart">
        ${gridYs}
        <line x1="0" y1="${padT + plotH}" x2="${W}" y2="${padT + plotH}" stroke="currentColor" stroke-opacity="0.14"/>
        ${bars}
      </svg>
    `;
  }

  function renderModelMix(win) {
    const pill = $('cache-pill');
    const bar = $('model-mix-bar');
    const list = $('model-mix-list');

    if (!win || !win.models?.length) {
      pill.textContent = '';
      bar.innerHTML = '';
      list.innerHTML = `<div class="chart-empty">No model activity in the last ${esc(activeRange)}.</div>`;
      return;
    }

    pill.textContent = `${win.cacheHitPct}% cache hit`;
    pill.title = `${formatTokens(win.cacheReadTokens)} cached vs ${formatTokens(win.inputTokens)} uncached input`;

    const models = win.models.slice(0, 6);
    bar.innerHTML = models
      .map((m, i) => {
        const col = SERIES_COLORS[i % SERIES_COLORS.length];
        const dim = hoveredModelId && hoveredModelId !== m.id ? ' dim' : '';
        return `<div class="mix-seg${dim}" data-model-id="${esc(m.id)}" style="width:${Math.max(1.5, m.sharePct)}%; background:${col}" title="${esc(m.label)}: ${m.sharePct}% (${formatTokens(m.fresh)} tokens)"></div>`;
      })
      .join('');

    list.innerHTML = models
      .map((m, i) => {
        const col = SERIES_COLORS[i % SERIES_COLORS.length];
        return `
          <div class="mix-row" data-model-id="${esc(m.id)}">
            <span class="mix-dot" style="background:${col}"></span>
            <span class="mix-name" title="${esc(m.id)}">${esc(m.label)}</span>
            <span class="mix-share">${m.sharePct >= 1 ? Math.round(m.sharePct) + '%' : '<1%'}</span>
            <span class="mix-tok">${esc(formatTokens(m.fresh))}</span>
            <span class="mix-turns">${m.turns}t</span>
          </div>
        `;
      })
      .join('');
  }

  function renderQuotaCurve(history, usage, mode) {
    const sec = $('quota-curve-section');
    const metaEl = $('quota-curve-meta');
    const wrap = $('quota-curve-chart');

    const cutoff = Date.now() - (activeRange === '7d' ? 7 * 86400000 : 86400000);
    const pts = history.filter((e) => Date.parse(e.ts) >= cutoff);

    if (pts.length < 2) {
      sec.classList.add('hidden');
      return;
    }
    sec.classList.remove('hidden');
    metaEl.textContent = `${pts.length} snapshots · ${mode === 'used' ? 'Used %' : 'Left %'}`;

    const W = 340;
    const H = 74;
    const padL = 24;
    const padR = 6;
    const padT = 6;
    const padB = 14;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const times = pts.map((p) => Date.parse(p.ts));
    const minT = times[0];
    const maxT = Math.max(times[times.length - 1], minT + 1000);
    const xOf = (t) => padL + ((t - minT) / (maxT - minT)) * plotW;
    const yOf = (v) => padT + (1 - Math.max(0, Math.min(1, v))) * plotH;

    const series = [];
    let ci = 0;
    for (const g of usage.groups || []) {
      for (const b of g.buckets || []) {
        series.push({
          id: b.id,
          label: `${resolveGroupDisplayName(g)} ${b.window === 'weekly' ? 'Wk' : b.window}`,
          color: SERIES_COLORS[ci % SERIES_COLORS.length],
        });
        ci += 1;
      }
    }

    const grid = [0, 0.5, 1].map((v) => {
      const y = yOf(v).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="currentColor" stroke-opacity="0.08" stroke-dasharray="2 3"/>
        <text x="${padL - 4}" y="${Number(y) + 3}" text-anchor="end" font-size="8.5" fill="currentColor" opacity="0.45">${Math.round(v * 100)}</text>
      `;
    }).join('');

    const paths = series.map((s) => {
      const coords = [];
      for (let i = 0; i < pts.length; i++) {
        const rem = pts[i].buckets?.[s.id];
        if (typeof rem !== 'number') continue;
        coords.push([xOf(times[i]), yOf(mode === 'used' ? 1 - rem : rem)]);
      }
      if (coords.length < 2) return '';
      const d = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const last = coords[coords.length - 1];
      return `
        <path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
        <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.2" fill="${s.color}"/>
      `;
    }).join('');

    const multiDay = (maxT - minT) > 20 * 3600000;
    const fmtAxis = (ms) => {
      const d = new Date(ms);
      return multiDay
        ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
        : d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    };
    const startLbl = fmtAxis(minT);
    const endLbl = fmtAxis(maxT);

    wrap.innerHTML = `
      <svg class="curve-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Recorded quota curve">
        ${grid}
        ${paths}
        <text x="${padL}" y="${H - 2}" font-size="8.5" fill="currentColor" opacity="0.5">${esc(startLbl)}</text>
        <text x="${W - padR}" y="${H - 2}" text-anchor="end" font-size="8.5" fill="currentColor" opacity="0.5">${esc(endLbl)}</text>
      </svg>
      <div class="curve-legend">
        ${series.map((s) => `<span class="curve-legend-item"><span class="curve-swatch" style="background:${s.color}"></span>${esc(s.label)}</span>`).join('')}
      </div>
    `;
  }

  // ---------- Settings Drawer ----------
  function syncSettingsDrawer(usage, settings, meta, payload) {
    const hudBtn = $('drawer-hud-btn');
    const resetBtn = $('reset-pos-btn');
    if (meta?.platform !== 'darwin' || !meta?.widgetAvailable) {
      hudBtn.disabled = true;
      hudBtn.classList.remove('on');
      hudBtn.setAttribute('aria-pressed', 'false');
      hudBtn.textContent = 'macOS only';
      resetBtn.disabled = true;
    } else {
      const on = Boolean(settings?.widgetEnabled);
      hudBtn.disabled = false;
      hudBtn.classList.toggle('on', on);
      hudBtn.setAttribute('aria-pressed', String(on));
      hudBtn.textContent = on ? 'On' : 'Off';
      resetBtn.disabled = !settings?.widgetPosition;
    }

    const mode = settings?.displayMode === 'used' ? 'used' : 'remaining';
    $('mode-remaining').classList.toggle('active', mode === 'remaining');
    $('mode-remaining').setAttribute('aria-pressed', String(mode === 'remaining'));
    $('mode-used').classList.toggle('active', mode === 'used');
    $('mode-used').setAttribute('aria-pressed', String(mode === 'used'));

    const barStyle = settings?.barStyle || 'classic';
    document.querySelectorAll('.style-btn').forEach((btn) => {
      const active = btn.dataset.barStyle === barStyle;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    document.querySelectorAll('.poll-btn').forEach((btn) => {
      const active = Number(btn.dataset.poll) === Number(settings?.pollIntervalSec || 120);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    if (usage?.groups) {
      const sel = $('select-primary');
      const opts = [{ value: 'lowest-weekly', label: 'Lowest Weekly' }];
      for (const g of usage.groups) {
        for (const b of g.buckets || []) {
          const w = b.window === 'weekly' ? 'Weekly' : b.window === '5h' ? '5-Hour' : b.window;
          opts.push({ value: b.id, label: `${resolveGroupDisplayName(g)} · ${w}` });
        }
      }
      const sig = opts.map((o) => o.value).join('|');
      if (sel.dataset.sig !== sig) {
        sel.dataset.sig = sig;
        sel.innerHTML = opts.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
      }
      const pref = settings?.primaryBucketId;
      sel.value = opts.some((o) => o.value === pref) ? pref : opts[0].value;
    }

    $('diag-path').textContent = meta?.agyBin || 'agy';
    if (rawOpen) {
      $('raw-json').textContent = JSON.stringify({ usage, settings, insights: payload.insights, meta }, null, 2);
    }
  }

  // ---------- Event wiring ----------
  $('refresh-btn').addEventListener('click', () => loadUsage(true));

  $('settings-btn').addEventListener('click', () => {
    settingsOpen = !settingsOpen;
    $('settings-btn').classList.toggle('active', settingsOpen);
    $('settings-btn').setAttribute('aria-pressed', String(settingsOpen));
    $('settings-drawer').classList.toggle('hidden', !settingsOpen);
    if (settingsOpen && latestPayload) {
      syncSettingsDrawer(latestPayload.usage, latestPayload.settings, latestPayload.meta, latestPayload);
    }
  });

  document.querySelectorAll('.range-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeRange = btn.dataset.range;
      hoveredBarIdx = null;
      hoveredModelId = null;
      document.querySelectorAll('.range-btn').forEach((b) => {
        const active = b.dataset.range === activeRange;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      if (latestPayload?.usage) {
        renderInsights(
          latestPayload.insights,
          latestPayload.history || [],
          latestPayload.usage,
          latestPayload.settings?.displayMode || 'remaining'
        );
      }
    });
  });

  document.querySelectorAll('.metric-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activityMetric = btn.dataset.metric;
      hoveredBarIdx = null;
      document.querySelectorAll('.metric-btn').forEach((b) => {
        const active = b.dataset.metric === activityMetric;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      if (latestPayload?.insights) {
        renderActivityChart(latestPayload.insights.windows?.[activeRange]);
      }
    });
  });

  // Activity bar hover inspection (in-place attribute update, no DOM rebuild)
  function applyBarHoverStyles() {
    const win = latestPayload?.insights?.windows?.[activeRange];
    updateActivityReadout(win);
    $('activity-chart').querySelectorAll('[data-bar-idx]').forEach((g) => {
      const idx = Number(g.dataset.barIdx);
      const rect = g.querySelector('.bar-rect');
      if (!rect) return;
      const b = win?.buckets?.[idx];
      const v = b ? (activityMetric === 'turns' ? b.turns : b.fresh) : 0;
      const isActive = hoveredBarIdx === idx;
      rect.setAttribute('fill', v === 0 ? 'currentColor' : isActive ? 'var(--primary)' : 'var(--s0)');
      rect.setAttribute('fill-opacity', String(v === 0 ? 0.1 : hoveredBarIdx !== null && !isActive ? 0.42 : 0.88));
    });
  }

  $('activity-chart').addEventListener('mouseover', (e) => {
    const g = e.target.closest('[data-bar-idx]');
    if (!g || !latestPayload?.insights) return;
    const idx = Number(g.dataset.barIdx);
    if (hoveredBarIdx !== idx) {
      hoveredBarIdx = idx;
      applyBarHoverStyles();
    }
  });
  $('activity-chart').addEventListener('mouseleave', () => {
    if (hoveredBarIdx !== null && latestPayload?.insights) {
      hoveredBarIdx = null;
      applyBarHoverStyles();
    }
  });

  // Model mix hover cross-highlighting (in-place class toggle, no DOM rebuild)
  function applyModelHoverStyles() {
    $('model-mix-bar').querySelectorAll('.mix-seg').forEach((seg) => {
      seg.classList.toggle('dim', Boolean(hoveredModelId && seg.dataset.modelId !== hoveredModelId));
    });
  }

  function bindModelHover(container) {
    container.addEventListener('mouseover', (e) => {
      const el = e.target.closest('[data-model-id]');
      if (!el || !latestPayload?.insights) return;
      const id = el.dataset.modelId;
      if (hoveredModelId !== id) {
        hoveredModelId = id;
        applyModelHoverStyles();
      }
    });
    container.addEventListener('mouseleave', () => {
      if (hoveredModelId !== null && latestPayload?.insights) {
        hoveredModelId = null;
        applyModelHoverStyles();
      }
    });
  }
  bindModelHover($('model-mix-bar'));
  bindModelHover($('model-mix-list'));

  $('ledger-view').addEventListener('click', (e) => {
    const modeEl = e.target.closest('[data-toggle-mode]');
    if (modeEl) {
      e.preventDefault();
      e.stopPropagation();
      const cur = latestPayload?.settings?.displayMode === 'used' ? 'used' : 'remaining';
      saveSettings({ displayMode: cur === 'used' ? 'remaining' : 'used' });
      return;
    }
    const resetEl = e.target.closest('[data-toggle-reset]');
    if (resetEl) {
      e.preventDefault();
      e.stopPropagation();
      const cur = latestPayload?.settings?.resetFormat === 'date' ? 'date' : 'relative';
      saveSettings({ resetFormat: cur === 'date' ? 'relative' : 'date' });
      return;
    }
    const btn = e.target.closest('[data-row-id]');
    if (!btn || !latestPayload?.usage) return;
    const id = btn.dataset.rowId;
    if (expandedRows.has(id)) expandedRows.delete(id);
    else expandedRows.add(id);
    renderLedger(
      latestPayload.usage,
      latestPayload.settings?.displayMode || 'remaining',
      latestPayload.burnRates || {}
    );
  });

  $('drawer-hud-btn').addEventListener('click', () => {
    const cur = Boolean(latestPayload?.settings?.widgetEnabled);
    saveSettings({ widgetEnabled: !cur });
  });

  $('footer-hud-btn').addEventListener('click', () => {
    const cur = Boolean(latestPayload?.settings?.widgetEnabled);
    saveSettings({ widgetEnabled: !cur });
  });

  $('mode-remaining').addEventListener('click', () => saveSettings({ displayMode: 'remaining' }));
  $('mode-used').addEventListener('click', () => saveSettings({ displayMode: 'used' }));

  document.querySelectorAll('.style-btn').forEach((btn) => {
    btn.addEventListener('click', () => saveSettings({ barStyle: btn.dataset.barStyle }));
  });

  document.querySelectorAll('.poll-btn').forEach((btn) => {
    btn.addEventListener('click', () => saveSettings({ pollIntervalSec: Number(btn.dataset.poll) }));
  });

  $('select-primary').addEventListener('change', (e) => {
    saveSettings({ primaryBucketId: e.target.value });
  });

  $('reset-pos-btn').addEventListener('click', () => saveSettings({ widgetPosition: null }));

  $('raw-toggle-btn').addEventListener('click', () => {
    rawOpen = !rawOpen;
    $('raw-toggle-btn').textContent = rawOpen ? 'Raw JSON ▾' : 'Raw JSON ▸';
    $('raw-toggle-btn').setAttribute('aria-expanded', String(rawOpen));
    $('raw-drawer').classList.toggle('hidden', !rawOpen);
    if (rawOpen && latestPayload) {
      $('raw-json').textContent = JSON.stringify(
        { usage: latestPayload.usage, settings: latestPayload.settings, insights: latestPayload.insights, meta: latestPayload.meta },
        null,
        2
      );
    }
  });

  $('copy-raw-btn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('raw-json').textContent || '');
      $('copy-raw-btn').textContent = 'Copied';
      setTimeout(() => { $('copy-raw-btn').textContent = 'Copy'; }, 1400);
    } catch {
      // clipboard blocked
    }
  });

  // Live 1s relative ticker (paused when pane is hidden)
  setInterval(() => {
    if (document.hidden || !latestPayload) return;
    if (!latestPayload.meta?.refreshing) {
      $('updated-ago').textContent = formatCompactAgo(latestPayload.meta?.lastUpdated);
    }
    syncRefreshButton();
    const isDate = latestPayload.settings?.resetFormat === 'date';
    document.querySelectorAll('[data-countdown]').forEach((el) => {
      const iso = el.getAttribute('data-countdown');
      if (!iso) return;
      if (el.hasAttribute('data-toggle-reset') && isDate) return;
      const prefix = el.getAttribute('data-countdown-prefix') || '';
      el.textContent = prefix + formatCompactCountdown(iso);
    });
  }, 1000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) loadUsage(false);
  });

  loadUsage(false);
  setInterval(() => {
    if (!document.hidden) loadUsage(false);
  }, UI_POLL_MS);
})();
