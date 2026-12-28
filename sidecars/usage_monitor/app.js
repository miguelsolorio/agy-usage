/*
 * Antigravity Usage — Telemetry Ledger + High-Density Insights frontend.
 */
(() => {
  const UI_POLL_MS = 10000;
  const HOT_RELOAD_POLL_MS = 2000;
  const UI_STATE_STORAGE_KEY = 'agy-usage-hot-reload-state';
  const $ = (id) => document.getElementById(id);

  let latestPayload = null;
  let latestTag = null;
  let fetching = false;
  let pendingForceRefresh = false;
  let requestSeq = 0;
  let cooldownUntilMs = 0;
  let rateLimited = false;
  let consecutiveNetErrors = 0;
  let reloading = false;
  let pendingRestoreScrollY = null;
  let loadedUiCore = document.documentElement.dataset.uiCore || null;
  let loadedCssHash = document.documentElement.dataset.cssHash || null;
  let loadedBootId = document.documentElement.dataset.bootId || null;

  let settingsOpen = false;
  let rawOpen = false;
  let activeRange = '7d';      // '24h' | '7d'
  let activityMetric = 'fresh'; // 'fresh' | 'turns'
  let hoveredBarIdx = null;
  let hoveredModelId = null;
  const expandedRows = new Set();

  // Restore transient UI state across hot reloads
  try {
    const savedRaw = sessionStorage.getItem(UI_STATE_STORAGE_KEY);
    if (savedRaw) {
      sessionStorage.removeItem(UI_STATE_STORAGE_KEY);
      const saved = JSON.parse(savedRaw);
      if (saved?.activeRange === '24h' || saved?.activeRange === '7d') activeRange = saved.activeRange;
      if (saved?.activityMetric === 'fresh' || saved?.activityMetric === 'turns') activityMetric = saved.activityMetric;
      if (typeof saved?.settingsOpen === 'boolean') settingsOpen = saved.settingsOpen;
      if (Array.isArray(saved?.expandedRows)) {
        for (const id of saved.expandedRows) expandedRows.add(id);
      }
      if (Number.isFinite(saved?.scrollY)) pendingRestoreScrollY = saved.scrollY;
    }
  } catch {
    // sessionStorage unavailable
  }

  function hotSwapStylesheet(nextCssHash) {
    const oldLink = document.querySelector('link[rel="stylesheet"][href*="/styles.css"]');
    if (!oldLink) return;
    const nextLink = document.createElement('link');
    nextLink.rel = 'stylesheet';
    nextLink.href = `/styles.css?v=${encodeURIComponent(nextCssHash)}`;
    nextLink.onload = () => oldLink.remove();
    nextLink.onerror = () => nextLink.remove();
    oldLink.insertAdjacentElement('afterend', nextLink);
  }

  function triggerUiReload() {
    if (reloading) return;
    reloading = true;
    try {
      sessionStorage.setItem(
        UI_STATE_STORAGE_KEY,
        JSON.stringify({
          activeRange,
          activityMetric,
          settingsOpen,
          expandedRows: [...expandedRows],
          scrollY: window.scrollY,
        })
      );
    } catch {
      // ignore
    }
    location.reload();
  }

  function checkHotReloadVersion(info) {
    if (!info || reloading) return;
    if (!loadedUiCore && info.uiCoreHash) loadedUiCore = info.uiCoreHash;
    if (!loadedCssHash && info.cssHash) loadedCssHash = info.cssHash;
    if (!loadedBootId && info.bootId) loadedBootId = info.bootId;

    if (info.uiCoreHash && loadedUiCore && info.uiCoreHash !== loadedUiCore) {
      triggerUiReload();
      return;
    }
    if (info.cssHash && loadedCssHash && info.cssHash !== loadedCssHash) {
      loadedCssHash = info.cssHash;
      hotSwapStylesheet(info.cssHash);
    }
    if (info.bootId && loadedBootId && info.bootId !== loadedBootId) {
      loadedBootId = info.bootId;
      latestTag = null;
      loadUsage(false);
    }
  }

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
      } else {
        root.setProperty('--background', '#f4f5f7');
        root.setProperty('--card', '#ffffff');
        root.setProperty('--secondary', '#e8eaed');
        root.setProperty('--muted', '#eef0f3');
        root.setProperty('--foreground', '#17191c');
        root.setProperty('--secondary-foreground', '#3b4046');
        root.setProperty('--muted-foreground', '#646c75');
        root.setProperty('--border', 'rgba(0, 0, 0, 0.09)');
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
    checkHotReloadVersion(meta);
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
      consecutiveNetErrors = 0;
      if (data?.unchanged && latestPayload) {
        latestPayload.meta = data.meta;
        syncMetaUI(data.meta);
        return;
      }
      latestTag = data?.tag || null;
      latestPayload = data;
      render(latestPayload);
      if (pendingRestoreScrollY !== null) {
        const y = pendingRestoreScrollY;
        pendingRestoreScrollY = null;
        requestAnimationFrame(() => window.scrollTo(0, y));
      }
    } catch (err) {
      if (seq === requestSeq) {
        consecutiveNetErrors += 1;
        // Tolerate brief disconnects while the sidecar hot-restarts
        if (consecutiveNetErrors <= 3 && !forceRefresh) {
          setTimeout(() => {
            if (!document.hidden) loadUsage(false);
          }, 600);
        } else {
          showError(err.message);
        }
      }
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
      fBtn.title = meta?.platform === 'darwin'
        ? 'Install Xcode Command Line Tools (xcode-select --install) to enable the macOS HUD'
        : 'Floating HUD is available on macOS';
    } else if (meta?.widgetBuilding) {
      fBtn.disabled = true;
      fBtn.setAttribute('aria-pressed', 'true');
      fDot.classList.remove('on');
      fLbl.textContent = 'Building…';
      fBtn.title = 'Compiling native macOS HUD widget (first run only)';
    } else {
      fBtn.disabled = false;
      const on = Boolean(settings?.widgetEnabled);
      fBtn.setAttribute('aria-pressed', String(on));
      fDot.classList.toggle('on', on);
      fLbl.textContent = on ? 'On' : 'Off';
      fBtn.title = 'Toggle on-screen HUD';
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
          <svg class="group-icon" width="15" height="15" viewBox="0 0 65 65" fill="none" xmlns="http://www.w3.org/2000/svg">
            <mask id="gem25_mask" style="mask-type:alpha" maskUnits="userSpaceOnUse" x="0" y="0" width="65" height="65">
              <path d="M32.447 0c.68 0 1.273.465 1.439 1.125a38.904 38.904 0 001.999 5.905c2.152 5 5.105 9.376 8.854 13.125 3.751 3.75 8.126 6.703 13.125 8.855a38.98 38.98 0 005.906 1.999c.66.166 1.124.758 1.124 1.438 0 .68-.464 1.273-1.125 1.439a38.902 38.902 0 00-5.905 1.999c-5 2.152-9.375 5.105-13.125 8.854-3.749 3.751-6.702 8.126-8.854 13.125a38.973 38.973 0 00-2 5.906 1.485 1.485 0 01-1.438 1.124c-.68 0-1.272-.464-1.438-1.125a38.913 38.913 0 00-2-5.905c-2.151-5-5.103-9.375-8.854-13.125-3.75-3.749-8.125-6.702-13.125-8.854a38.973 38.973 0 00-5.905-2A1.485 1.485 0 010 32.448c0-.68.465-1.272 1.125-1.438a38.903 38.903 0 005.905-2c5-2.151 9.376-5.104 13.125-8.854 3.75-3.749 6.703-8.125 8.855-13.125a38.972 38.972 0 001.999-5.905A1.485 1.485 0 0132.447 0z" fill="#000"/>
              <path d="M32.447 0c.68 0 1.273.465 1.439 1.125a38.904 38.904 0 001.999 5.905c2.152 5 5.105 9.376 8.854 13.125 3.751 3.75 8.126 6.703 13.125 8.855a38.98 38.98 0 005.906 1.999c.66.166 1.124.758 1.124 1.438 0 .68-.464 1.273-1.125 1.439a38.902 38.902 0 00-5.905 1.999c-5 2.152-9.375 5.105-13.125 8.854-3.749 3.751-6.702 8.126-8.854 13.125a38.973 38.973 0 00-2 5.906 1.485 1.485 0 01-1.438 1.124c-.68 0-1.272-.464-1.438-1.125a38.913 38.913 0 00-2-5.905c-2.151-5-5.103-9.375-8.854-13.125-3.75-3.749-8.125-6.702-13.125-8.854a38.973 38.973 0 00-5.905-2A1.485 1.485 0 010 32.448c0-.68.465-1.272 1.125-1.438a38.903 38.903 0 005.905-2c5-2.151 9.376-5.104 13.125-8.854 3.75-3.749 6.703-8.125 8.855-13.125a38.972 38.972 0 001.999-5.905A1.485 1.485 0 0132.447 0z" fill="url(#gem25_p0)"/>
            </mask>
            <g mask="url(#gem25_mask)">
              <g filter="url(#gem25_f0)"><path d="M-5.859 50.734c7.498 2.663 16.116-2.33 19.249-11.152 3.133-8.821-.406-18.131-7.904-20.794-7.498-2.663-16.116 2.33-19.25 11.151-3.132 8.822.407 18.132 7.905 20.795z" fill="#FFE432"/></g>
              <g filter="url(#gem25_f1)"><path d="M27.433 21.649c10.3 0 18.651-8.535 18.651-19.062 0-10.528-8.35-19.062-18.651-19.062S8.78-7.94 8.78 2.587c0 10.527 8.35 19.062 18.652 19.062z" fill="#FC413D"/></g>
              <g filter="url(#gem25_f2)"><path d="M20.184 82.608c10.753-.525 18.918-12.244 18.237-26.174-.68-13.93-9.95-24.797-20.703-24.271C6.965 32.689-1.2 44.407-.519 58.337c.681 13.93 9.95 24.797 20.703 24.271z" fill="#00B95C"/></g>
              <g filter="url(#gem25_f3)"><path d="M20.184 82.608c10.753-.525 18.918-12.244 18.237-26.174-.68-13.93-9.95-24.797-20.703-24.271C6.965 32.689-1.2 44.407-.519 58.337c.681 13.93 9.95 24.797 20.703 24.271z" fill="#00B95C"/></g>
              <g filter="url(#gem25_f4)"><path d="M30.954 74.181c9.014-5.485 11.427-17.976 5.389-27.9-6.038-9.925-18.241-13.524-27.256-8.04-9.015 5.486-11.428 17.977-5.39 27.902 6.04 9.924 18.242 13.523 27.257 8.038z" fill="#00B95C"/></g>
              <g filter="url(#gem25_f5)"><path d="M67.391 42.993c10.132 0 18.346-7.91 18.346-17.666 0-9.757-8.214-17.667-18.346-17.667s-18.346 7.91-18.346 17.667c0 9.757 8.214 17.666 18.346 17.666z" fill="#3186FF"/></g>
              <g filter="url(#gem25_f6)"><path d="M-13.065 40.944c9.33 7.094 22.959 4.869 30.442-4.972 7.483-9.84 5.987-23.569-3.343-30.663C4.704-1.786-8.924.439-16.408 10.28c-7.483 9.84-5.986 23.57 3.343 30.664z" fill="#FBBC04"/></g>
              <g filter="url(#gem25_f7)"><path d="M34.74 51.43c11.135 7.656 25.896 5.524 32.968-4.764 7.073-10.287 3.779-24.832-7.357-32.488C49.215 6.52 34.455 8.654 27.382 18.94c-7.072 10.288-3.779 24.833 7.357 32.49z" fill="#3186FF"/></g>
              <g filter="url(#gem25_f8)"><path d="M54.984-2.336c2.833 3.852-.808 11.34-8.131 16.727-7.324 5.387-15.557 6.631-18.39 2.78-2.833-3.853.807-11.342 8.13-16.728 7.324-5.387 15.558-6.631 18.39-2.78z" fill="#749BFF"/></g>
              <g filter="url(#gem25_f9)"><path d="M31.727 16.104C43.053 5.598 46.94-8.626 40.41-15.666c-6.53-7.04-21.006-4.232-32.332 6.274s-15.214 24.73-8.683 31.77c6.53 7.04 21.006 4.232 32.332-6.274z" fill="#FC413D"/></g>
              <g filter="url(#gem25_f10)"><path d="M8.51 53.838c6.732 4.818 14.46 5.55 17.262 1.636 2.802-3.915-.384-10.994-7.116-15.812-6.731-4.818-14.46-5.55-17.261-1.636-2.802 3.915.383 10.994 7.115 15.812z" fill="#FFEE48"/></g>
            </g>
            <defs>
              <filter id="gem25_f0" x="-19.824" y="13.152" width="39.274" height="43.217" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="2.46"/></filter>
              <filter id="gem25_f1" x="-15.001" y="-40.257" width="84.868" height="85.688" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="11.891"/></filter>
              <filter id="gem25_f2" x="-20.776" y="11.927" width="79.454" height="90.916" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="10.109"/></filter>
              <filter id="gem25_f3" x="-20.776" y="11.927" width="79.454" height="90.916" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="10.109"/></filter>
              <filter id="gem25_f4" x="-19.845" y="15.459" width="79.731" height="81.505" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="10.109"/></filter>
              <filter id="gem25_f5" x="29.832" y="-11.552" width="75.117" height="73.758" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="9.606"/></filter>
              <filter id="gem25_f6" x="-38.583" y="-16.253" width="78.135" height="78.758" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="8.706"/></filter>
              <filter id="gem25_f7" x="8.107" y="-5.966" width="78.877" height="77.539" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="7.775"/></filter>
              <filter id="gem25_f8" x="13.587" y="-18.488" width="56.272" height="51.81" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="6.957"/></filter>
              <filter id="gem25_f9" x="-15.526" y="-31.297" width="70.856" height="69.306" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="5.876"/></filter>
              <filter id="gem25_f10" x="-14.168" y="20.964" width="55.501" height="51.571" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="7.273"/></filter>
              <linearGradient id="gem25_p0" x1="18.447" y1="43.42" x2="52.153" y2="15.004" gradientUnits="userSpaceOnUse"><stop stop-color="#4893FC"/><stop offset=".27" stop-color="#4893FC"/><stop offset=".777" stop-color="#969DFF"/><stop offset="1" stop-color="#BD99FE"/></linearGradient>
            </defs>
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

  function sortBuckets(buckets) {
    const rank = (w) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2);
    return [...(buckets || [])]
      .map((b, i) => ({ b, i }))
      .sort((a, c) => rank(a.b?.window) - rank(c.b?.window) || a.i - c.i)
      .map((x) => x.b);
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
        const rowsHtml = sortBuckets(g.buckets)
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

    const W = Math.max(180, Math.round(wrap.clientWidth || 340));
    const H = 72;
    const padT = 6;
    const plotH = H - padT - 1;
    const n = buckets.length;
    const slotW = W / n;
    const barGap = n > 12 ? Math.max(2, Math.min(4, slotW * 0.22)) : Math.max(8, Math.min(14, slotW * 0.2));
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
          ? 'var(--accent)'
          : 'var(--s0)';
      const opacity = v === 0 ? 0.1 : (hoveredBarIdx !== null && !isActive ? 0.42 : 0.88);

      return `
        <g class="bar-hit" data-bar-idx="${i}">
          <rect x="${(i * slotW).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent"/>
          <rect class="bar-rect" x="${x}" y="${y}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2.5" fill="${fill}" fill-opacity="${opacity}"/>
        </g>
      `;
    }).join('');

    let axisHtml;
    if (n <= 7) {
      axisHtml = `
        <div class="bar-axis bar-axis-grid" style="grid-template-columns: repeat(${n}, 1fr)">
          ${buckets.map((b) => `<span class="bar-axis-lbl">${esc(b.label)}</span>`).join('')}
        </div>
      `;
    } else {
      const ticks = buckets
        .map((b, i) => {
          if (i !== 0 && i % 6 !== 0 && i !== n - 1) return '';
          const pct = ((i + 0.5) / n) * 100;
          const alignClass = i === 0 ? ' start' : i === n - 1 ? ' end' : '';
          return `<span class="bar-axis-tick${alignClass}" style="left:${pct.toFixed(2)}%">${esc(b.label)}</span>`;
        })
        .join('');
      axisHtml = `<div class="bar-axis bar-axis-abs">${ticks}</div>`;
    }

    wrap.innerHTML = `
      <svg class="bar-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Activity bar chart">
        ${gridYs}
        <line x1="0" y1="${padT + plotH}" x2="${W}" y2="${padT + plotH}" stroke="currentColor" stroke-opacity="0.14"/>
        ${bars}
      </svg>
      ${axisHtml}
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

    const W = Math.max(160, Math.round((wrap.clientWidth || 340) - 28));
    const H = 60;
    const padL = 2;
    const padR = 5;
    const padT = 5;
    const padB = 5;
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
      for (const b of sortBuckets(g.buckets)) {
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
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="currentColor" stroke-opacity="0.08" stroke-dasharray="2 3"/>`;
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
        <path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
        <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.6" fill="${s.color}"/>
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
      <div class="curve-frame">
        <div class="curve-yaxis" aria-hidden="true">
          <span>100</span>
          <span>50</span>
          <span>0</span>
        </div>
        <div class="curve-plot-col">
          <svg class="curve-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Recorded quota curve">
            ${grid}
            ${paths}
          </svg>
          <div class="curve-xaxis">
            <span>${esc(startLbl)}</span>
            <span>${esc(endLbl)}</span>
          </div>
        </div>
      </div>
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
      hudBtn.textContent = meta?.platform === 'darwin' ? 'Needs Xcode CLI' : 'macOS only';
      resetBtn.disabled = true;
    } else if (meta?.widgetBuilding) {
      hudBtn.disabled = true;
      hudBtn.classList.remove('on');
      hudBtn.setAttribute('aria-pressed', 'true');
      hudBtn.textContent = 'Building…';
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
      const opts = [];
      for (const g of usage.groups) {
        for (const b of sortBuckets(g.buckets)) {
          const w = b.window === 'weekly' ? 'Weekly' : b.window === '5h' ? '5-Hour' : b.window;
          opts.push({ value: b.id, label: `${resolveGroupDisplayName(g)} · ${w}` });
        }
      }
      opts.push(
        { value: 'lowest-5h', label: 'Lowest 5-Hour' },
        { value: 'lowest-weekly', label: 'Lowest Weekly' }
      );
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
      rect.setAttribute('fill', v === 0 ? 'currentColor' : isActive ? 'var(--accent)' : 'var(--s0)');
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

  // Keep chart SVG viewBoxes matched 1:1 to panel width on resize (zero stretching)
  if (typeof ResizeObserver === 'function') {
    let lastChartWidth = 0;
    let resizeRaf = 0;
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect?.width || 0);
      if (!w || w === lastChartWidth) return;
      lastChartWidth = w;
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (!latestPayload?.usage) return;
        renderActivityChart(latestPayload.insights?.windows?.[activeRange] || null);
        renderQuotaCurve(
          latestPayload.history || [],
          latestPayload.usage,
          latestPayload.settings?.displayMode || 'remaining'
        );
      });
    });
    ro.observe($('insights-view'));
  }

  // Sync initial button states if restored from hot-reload sessionStorage
  if (settingsOpen) {
    $('settings-btn').classList.add('active');
    $('settings-btn').setAttribute('aria-pressed', 'true');
    $('settings-drawer').classList.remove('hidden');
  }
  document.querySelectorAll('.range-btn').forEach((b) => {
    const active = b.dataset.range === activeRange;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('.metric-btn').forEach((b) => {
    const active = b.dataset.metric === activityMetric;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });

  // Lightweight hot-reload version check while sidecar panel is visible
  setInterval(async () => {
    if (document.hidden || reloading) return;
    try {
      const info = await apiFetch('/api/version', { method: 'GET' });
      checkHotReloadVersion(info);
    } catch {
      // ignore transient disconnect during backend restart
    }
  }, HOT_RELOAD_POLL_MS);

  loadUsage(false);
  setInterval(() => {
    if (!document.hidden) loadUsage(false);
  }, UI_POLL_MS);
})();
