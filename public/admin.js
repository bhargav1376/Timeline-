/* global L */
import { initLayoutDesigner, initDualSidebarResizers } from './layout-designer.js?v=64';

function formatShortName(name, maxVisible = 7) {
  const clean = String(name || '').trim();
  if (!clean) return 'User';
  return clean.length > maxVisible ? `${clean.slice(0, maxVisible)}...` : clean;
}

if ('serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let swReloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swReloaded) return;
    swReloaded = true;
    window.location.reload();
  });
  navigator.serviceWorker.register('/sw.js').then((reg) => reg.update().catch(() => {})).catch(() => {});
}

const ADMIN_TOKEN_KEY = 'geotimeline_admin_token';
const ADMIN_SETTINGS_KEY = 'geotimeline_admin_settings_v1';

function loadAdminSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(ADMIN_SETTINGS_KEY) || '{}');
    const pollMs = [3000, 5000, 12000].includes(Number(raw.pollMs)) ? Number(raw.pollMs) : 5000;
    return {
      pollMs,
      mapLayer: typeof raw.mapLayer === 'string' && raw.mapLayer ? raw.mapLayer : '',
      autoFitOnSelect: raw.autoFitOnSelect !== false,
    };
  } catch {
    return { pollMs: 5000, mapLayer: '', autoFitOnSelect: true };
  }
}

function saveAdminSettings() {
  try {
    localStorage.setItem(ADMIN_SETTINGS_KEY, JSON.stringify(state.adminSettings));
  } catch {
    // Ignore storage quota errors
  }
}

const TILE_PROVIDERS = {
  google_streets: {
    url: 'https://mt{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
    subdomains: '0123',
    attribution: '&copy; Google Maps',
  },
  google_hybrid: {
    url: 'https://mt{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
    subdomains: '0123',
    attribution: '&copy; Google Maps',
  },
  google_satellite: {
    url: 'https://mt{s}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}',
    subdomains: '0123',
    attribution: '&copy; Google Maps',
  },
  osm: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    subdomains: 'abc',
    attribution: '&copy; OpenStreetMap contributors',
  },
};

const state = {
  adminToken: sessionStorage.getItem(ADMIN_TOKEN_KEY) || '',
  authenticated: false,
  pollTimer: null,
  users: [],
  selectedUserId: null,
  selectedUserTimeline: null,
  selectedPointId: null,
  selectedPinId: null,
  keepSelectedPopupOpen: false,
  autoPanPopupOnce: false,
  isRebuildingOverlays: false,
  timelineRenderLimit: 60,
  fullViewRenderLimit: 100,
  fullViewMode: null,
  activeDate: getTodayDateKey(),
  theme: 'dark',
  map: null,
  tileLayer: null,
  usersLayer: null,
  timelineLayer: null,
  selectedPointMarker: null,
  hasFittedOnce: false,
  hasFittedSelectedUser: false,
  persistent: true,
  cloudNoticeDismissed: false,
  ephemeralUsersMap: new Map(),
  ephemeralTrackOverrides: new Map(),
  ephemeralTimelineCache: new Map(),
  deletedUserIds: new Set(),
  layoutDesigner: null,
  lastUsersSignature: '',
  lastTimelineSignature: '',
  adminSettings: loadAdminSettings(),
  managedUserId: null,
  managedUserRunning: true,
  managedUserIntervalSec: 5,
};

const el = (id) => document.getElementById(id);

function getTodayDateKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatDistance(meters) {
  if (!meters || meters < 1000) return `${Math.round(meters || 0)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getContrastTextColor(bgColor) {
  const str = String(bgColor || '#2563eb').trim().toLowerCase();
  if (str === 'white' || str === '#fff' || str === '#ffffff') return '#0f172a';
  const colors = [];
  for (const m of str.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    let hex = m[1];
    if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    colors.push([
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ]);
  }
  for (const m of str.matchAll(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/gi)) {
    colors.push([Number(m[1]), Number(m[2]), Number(m[3])]);
  }
  if (colors.length === 0) return '#ffffff';
  const avgLum =
    colors.reduce((sum, [r, g, b]) => sum + (0.299 * r + 0.587 * g + 0.114 * b), 0) / colors.length;
  return avgLum >= 175 ? '#0f172a' : '#ffffff';
}

function googleMapsUrl(lat, lng) {
  return `https://www.google.com/maps?q=${Number(lat).toFixed(7)},${Number(lng).toFixed(7)}`;
}

async function copyAdminCoords(lat, lng) {
  const text = `${Number(lat).toFixed(6)}, ${Number(lng).toFixed(6)}`;
  try {
    await navigator.clipboard.writeText(text);
    showAdminToast(`Copied ${text}`);
  } catch {
    showAdminToast(`Coordinates: ${text}`);
  }
}

const ADMIN_COPY_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
const ADMIN_SETTINGS_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>`;
const ADMIN_MAP_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>`;
const ADMIN_TRASH_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>`;

function showAdminToast(msg) {
  const toast = el('toast');
  const msgEl = el('toastMsg');
  if (!toast || !msgEl) return;
  msgEl.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(showAdminToast._t);
  showAdminToast._t = setTimeout(() => toast.classList.add('hidden'), 4500);
}

function showAdminConfirmPop(msg, options = {}) {
  return new Promise((resolve) => {
    const box = el('confirmToast');
    const titleEl = el('confirmToastTitle');
    const msgEl = el('confirmToastMsg');
    const okBtn = el('confirmToastOkBtn');
    const cancelBtn = el('confirmToastCancelBtn');
    const closeBtn = el('confirmToastCloseBtn');
    if (!box || !msgEl || !okBtn || !cancelBtn || !closeBtn) {
      resolve(false);
      return;
    }
    clearTimeout(showAdminToast._t);
    el('toast')?.classList.add('hidden');
    const isLogout = options.mode === 'logout';
    box.classList.remove('is-confirming-yes', 'is-confirming-no', 'is-logout-mode');
    if (isLogout) box.classList.add('is-logout-mode');
    if (titleEl) titleEl.textContent = options.title || 'Confirm Delete';
    okBtn.textContent = options.confirmText || 'Yes, Delete';
    cancelBtn.textContent = options.cancelText || 'No';
    msgEl.textContent = msg;
    box.classList.remove('hidden');

    let settled = false;
    const finish = (result, animClass) => {
      if (settled) return;
      settled = true;
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      box.removeEventListener('click', onBackdropClick);
      box.classList.add(animClass);
      const delay = result ? 420 : 270;
      setTimeout(() => {
        box.classList.add('hidden');
        box.classList.remove('is-confirming-yes', 'is-confirming-no', 'is-logout-mode');
        resolve(result);
      }, delay);
    };
    const onOk = () => finish(true, 'is-confirming-yes');
    const onCancel = () => finish(false, 'is-confirming-no');
    const onBackdropClick = (e) => {
      if (e.target === box) onCancel();
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    box.addEventListener('click', onBackdropClick);
  });
}

async function toggleAdminUserTracking(userId, userName, nextActive) {
  if (!state.authenticated || !userId) return;
  try {
    state.ephemeralTrackOverrides.set(userId, nextActive);
    const cachedUser = state.ephemeralUsersMap.get(userId);
    if (cachedUser) cachedUser.trackingActive = nextActive;
    const listUser = state.users.find((item) => item.id === userId);
    if (listUser) listUser.trackingActive = nextActive;
    renderUsersList();

    const resp = await fetch(`/api/admin/users/${encodeURIComponent(userId)}/tracking`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ active: nextActive }),
    });
    if (resp.status === 401) {
      showLoginGate('Session expired. Please sign in again.');
      return;
    }
    if (!resp.ok) {
      showAdminToast('Failed to update user tracking status');
      return;
    }
    await fetchUsers();
    if (state.selectedUserId === userId) {
      await loadSelectedUserTimeline(false);
    }
    showAdminToast(`${nextActive ? 'Started' : 'Stopped'} tracking for ${userName || userId}`);
  } catch {
    showAdminToast('Could not update tracking status');
  }
}

async function deleteAdminUser(userId, userName) {
  const confirmed = await showAdminConfirmPop(
    `Delete user "${userName}" and all their tracked coordinates and pins?`
  );
  if (!confirmed) return;
  const resp = await fetch(`/api/admin/users/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (resp.status === 401) {
    showLoginGate('Session expired. Please sign in again.');
    return;
  }
  if (!resp.ok) {
    showAdminToast('Failed to delete user');
    return;
  }
  state.deletedUserIds.add(userId);
  state.ephemeralUsersMap.delete(userId);
  state.ephemeralTimelineCache.delete(userId);
  state.ephemeralTrackOverrides.delete(userId);
  if (state.selectedUserId === userId) {
    clearSelectedUser();
  }
  await fetchUsers();
  showAdminToast(`Deleted user "${userName}"`);
}

function authHeaders(extra = {}) {
  return {
    ...extra,
    ...(state.adminToken ? { Authorization: `Bearer ${state.adminToken}` } : {}),
  };
}

function showLoginGate(message = '') {
  state.authenticated = false;
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  el('btnAdminLogout').classList.add('hidden');
  const pwdInput = el('adminPasswordInput');
  const toggleBtn = el('btnToggleAdminPwd');
  if (pwdInput) pwdInput.type = 'password';
  if (toggleBtn) {
    toggleBtn.classList.remove('is-visible');
    toggleBtn.setAttribute('aria-label', 'Show password');
    toggleBtn.setAttribute('title', 'Show password');
  }
  el('adminLoginModal').classList.remove('hidden');
  if (message) {
    showAdminToast(message);
  }
  setTimeout(() => el('adminIdInput').focus(), 40);
}

async function verifyExistingSession() {
  if (!state.adminToken) return false;
  try {
    const resp = await fetch('/api/admin/verify', { headers: authHeaders() });
    if (!resp.ok) return false;
    const data = await resp.json();
    return Boolean(data.authenticated);
  } catch {
    return false;
  }
}

async function submitAdminLogin() {
  const id = el('adminIdInput').value.trim();
  const password = el('adminPasswordInput').value;
  const submitBtn = el('btnAdminLoginSubmit');

  if (!id || !password) {
    showAdminToast('Enter both Access ID and Password.');
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing in…';
  }

  try {
    const resp = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, password }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      showAdminToast(data.error || 'Invalid credentials.');
      return;
    }

    state.adminToken = data.token;
    state.authenticated = true;
    sessionStorage.setItem(ADMIN_TOKEN_KEY, data.token);
    el('adminPasswordInput').value = '';
    el('adminLoginModal').classList.add('hidden');
    el('btnAdminLogout').classList.remove('hidden');
    showAdminToast('Signed in to Console');

    state.layoutDesigner?.loadFromCloud();
    startAdminPolling();
  } catch {
    showAdminToast('Unable to reach server for sign in.');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Sign In to Console';
    }
  }
}

function logoutAdmin() {
  state.adminToken = '';
  sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  clearSelectedUser();
  state.users = [];
  renderUsersList();
  showLoginGate('Signed out.');
}

function initMap() {
  const layerKey = el('adminLayerSelect')?.value || state.adminSettings?.mapLayer || 'google_streets';
  const provider = TILE_PROVIDERS[layerKey] || TILE_PROVIDERS.google_streets;
  state.map = L.map('map', { zoomControl: true, attributionControl: false, preferCanvas: true }).setView([17.4259, 78.3264], 13);
  state.tileLayer = L.tileLayer(provider.url, {
    maxZoom: 20,
    subdomains: provider.subdomains,
    attribution: provider.attribution,
    keepBuffer: 4,
    updateWhenIdle: false,
  }).addTo(state.map);
  state.usersLayer = L.layerGroup().addTo(state.map);
  state.timelineLayer = L.layerGroup().addTo(state.map);
  state.map.on('click', () => {
    if (state.selectedPointId || state.selectedPinId) {
      clearAdminAllSelections();
    }
  });
}

async function fetchUsers() {
  if (!state.authenticated) return;
  const resp = await fetch('/api/admin/users', { headers: authHeaders() });
  if (resp.status === 401) {
    showLoginGate('Session expired. Please sign in again.');
    return;
  }
  if (!resp.ok) return;
  const data = await resp.json();
  state.persistent = data.persistent !== false;
  const cloudNotice = el('adminCloudNotice');
  if (cloudNotice) {
    cloudNotice.classList.toggle('hidden', state.persistent || state.cloudNoticeDismissed);
  }

  let incomingUsers = (data.users || []).filter((u) => !state.deletedUserIds.has(u.id));
  if (!state.persistent) {
    for (const u of incomingUsers) {
      const prev = state.ephemeralUsersMap.get(u.id);
      const prevTs = Date.parse(prev?.latestPoint?.timestamp || 0);
      const newTs = Date.parse(u.latestPoint?.timestamp || 0);
      const overrideTrack = state.ephemeralTrackOverrides.has(u.id)
        ? state.ephemeralTrackOverrides.get(u.id)
        : prev?.trackingActive !== undefined && u.trackingActive === true
          ? prev.trackingActive
          : u.trackingActive !== false;
      state.ephemeralUsersMap.set(u.id, {
        ...prev,
        ...u,
        pointCount: Math.max(prev?.pointCount || 0, u.pointCount || 0),
        pinCount: Math.max(prev?.pinCount || 0, u.pinCount || 0),
        totalDistanceMeters: Math.max(prev?.totalDistanceMeters || 0, u.totalDistanceMeters || 0),
        latestPoint: prevTs > newTs ? prev.latestPoint : u.latestPoint || prev?.latestPoint || null,
        trackingActive: overrideTrack,
      });
    }
    incomingUsers = [...state.ephemeralUsersMap.values()].sort((a, b) => {
      const ta = Date.parse(a.latestPoint?.timestamp || a.createdAt || 0);
      const tb = Date.parse(b.latestPoint?.timestamp || b.createdAt || 0);
      return tb - ta;
    });
  }
  state.users = incomingUsers;

  el('adminUserCount').textContent = String(state.users.length);
  const runningCount = state.users.filter((u) => u.trackingActive !== false).length;
  if (el('adminRunningCount')) {
    el('adminRunningCount').textContent = `${runningCount} / ${state.users.length}`;
  }
  const totalPts = state.users.reduce((sum, u) => sum + (u.pointCount || 0), 0);
  el('adminPointCount').textContent = String(totalPts);

  const usersSig = JSON.stringify({
    sel: state.selectedUserId || '',
    items: state.users.map((u) => [
      u.id,
      u.name,
      u.contact || '',
      u.pointCount || 0,
      u.pinCount || 0,
      u.trackingActive !== false,
      u.trackIntervalSec || 5,
      JSON.stringify(u.settings || {}),
      u.latestPoint?.timestamp || '',
      u.avatarColor || '',
    ]),
  });

  if (usersSig !== state.lastUsersSignature) {
    state.lastUsersSignature = usersSig;
    renderUsersList();
    renderAllUsersMarkers();
    if (state.fullViewMode === 'users') renderAdminFullViewContent();
  }
}

function createAdminUserCardElement(u, fromFullscreen = false) {
  const isSelected = state.selectedUserId === u.id;
  const latest = u.latestPoint;
  const coordStr = latest ? `${latest.lat.toFixed(6)}, ${latest.lng.toFixed(6)}` : 'No coordinates yet';

  const card = document.createElement('div');
  card.className = `admin-user-card ${isSelected ? 'selected' : ''}`;
  card.addEventListener('click', () => {
    if (fromFullscreen) closeAdminFullView();
    selectUser(u.id);
  });

  const initial = (u.name || 'U').trim()[0].toUpperCase();
  const codeBadge = u.userCode ? ` <span class="tiny-meta" style="font-family:var(--mono);opacity:0.85;">(${escapeHtml(u.userCode)})</span>` : '';
  const isRunning = u.trackingActive !== false;
  const intervalSec = Number.isFinite(Number(u.trackIntervalSec)) && Number(u.trackIntervalSec) >= 1
    ? Math.round(Number(u.trackIntervalSec))
    : 5;
  const intervalLabel = intervalSec >= 60 && intervalSec % 60 === 0 ? `${intervalSec / 60}m` : `${intervalSec}s`;
  const mapLayerLabels = {
    google_streets: 'Google Maps',
    google_hybrid: 'Hybrid',
    google_satellite: 'Satellite',
    google_terrain: 'Terrain',
    osm: 'OSM',
  };
  const userLayerLabel = mapLayerLabels[u.settings?.mapLayer] || 'Google Maps';
  const userAlertsLabel = u.settings?.toastsEnabled === false ? 'Alerts Off' : 'Alerts On';
  const statusPill = `<span class="admin-track-pill ${isRunning ? 'is-running' : 'is-stopped'}"><span class="admin-track-dot"></span>${isRunning ? 'Running' : 'Stopped'}</span><span class="admin-interval-pill" title="Tracking time frame">⏱ ${intervalLabel}</span>`;
  card.innerHTML = `
    <div class="admin-user-head">
      <div class="admin-user-ident">
        <span class="profile-avatar-dot" style="background:${escapeHtml(u.avatarColor || '#2563eb')};color:${getContrastTextColor(u.avatarColor || '#2563eb')}">${escapeHtml(initial)}</span>
        <div style="min-width:0">
          <div class="admin-user-name">${escapeHtml(u.name)}${codeBadge}${statusPill}</div>
          <div class="tiny-meta">${u.contact ? `${escapeHtml(u.contact)} • ` : ''}${u.pointCount} fixes • ${u.pinCount} pins • ${userLayerLabel} • ${userAlertsLabel}</div>
        </div>
      </div>
      <div class="segment-actions">
        <button class="mini-btn btn-admin-settings-pill btn-admin-icon-only" type="button" data-manage-user="${escapeHtml(u.id)}" title="Open user Tracker Settings" aria-label="User Settings">${ADMIN_SETTINGS_SVG}</button>
        <button class="mini-btn btn-admin-track-action ${isRunning ? 'mini-btn-stop' : 'mini-btn-start'}" type="button" data-toggle-track="${escapeHtml(u.id)}" title="${isRunning ? 'Stop tracking for this user' : 'Start tracking for this user'}">${isRunning ? '⏹ Stop' : '▶ Start'}</button>
        ${latest ? `<a class="mini-btn btn-admin-map-icon btn-admin-icon-only" href="${googleMapsUrl(latest.lat, latest.lng)}" target="_blank" rel="noopener" title="Open in Google Maps" aria-label="Open in Google Maps" style="text-decoration:none;">${ADMIN_MAP_SVG}</a>` : ''}
        <button class="mini-btn btn-admin-delete-icon btn-admin-icon-only" type="button" data-del-user="${escapeHtml(u.id)}" title="Delete user and all their history" aria-label="Delete user">${ADMIN_TRASH_SVG}</button>
      </div>
    </div>
    <div class="admin-user-coords">
      <span class="coords-copy-wrap">
        <span>${coordStr}</span>
        ${latest ? `<button type="button" class="btn-copy-coord-icon" data-copy-user-coords title="Copy coordinates" aria-label="Copy coordinates">${ADMIN_COPY_SVG}</button>` : ''}
      </span>
      <span class="tiny-meta">${latest ? formatTime(latest.timestamp) : ''}</span>
    </div>
    ${latest?.address ? `<div class="tiny-meta">${escapeHtml(latest.address)}</div>` : ''}
  `;

  const link = card.querySelector('a');
  if (link) link.addEventListener('click', (e) => e.stopPropagation());
  card.querySelector('[data-copy-user-coords]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (latest) copyAdminCoords(latest.lat, latest.lng);
  });
  card.querySelector('[data-manage-user]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openAdminUserManageModal(u.id);
  });
  card.querySelector('[data-toggle-track]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAdminUserTracking(u.id, u.name, !isRunning);
  });
  card.querySelector('[data-del-user]').addEventListener('click', (e) => {
    e.stopPropagation();
    deleteAdminUser(u.id, u.name);
  });
  return card;
}

function renderUsersList() {
  const container = el('adminUsersList');
  if (state.users.length === 0) {
    container.innerHTML = '<div class="empty-mini">No users or tracked locations recorded yet.</div>';
    return;
  }

  container.innerHTML = '';
  for (const u of state.users) {
    container.appendChild(createAdminUserCardElement(u, false));
  }
}

function renderAllUsersMarkers() {
  if (!state.map || !state.usersLayer) return;
  state.usersLayer.clearLayers();
  const bounds = [];

  // When a single user is selected, show ONLY that user on the map
  const usersToShow = state.selectedUserId
    ? state.users.filter((u) => u.id === state.selectedUserId)
    : state.users;

  for (const u of usersToShow) {
    const latest = u.latestPoint;
    if (!latest) continue;
    bounds.push([latest.lat, latest.lng]);

    const initial = (u.name || 'U').trim()[0].toUpperCase();
    const isSelected = state.selectedUserId === u.id;
    const icon = L.divIcon({
      className: '',
      html: `<div class="admin-map-avatar ${isSelected ? 'selected' : ''}" style="background:${escapeHtml(u.avatarColor || '#2563eb')};color:${getContrastTextColor(u.avatarColor || '#2563eb')}">${escapeHtml(initial)}</div>`,
      iconSize: [34, 34],
      iconAnchor: [17, 17],
    });

    const marker = L.marker([latest.lat, latest.lng], {
      icon,
      zIndexOffset: isSelected ? 1000 : 500,
    }).addTo(state.usersLayer);

    marker.bindTooltip(
      `<strong>${escapeHtml(u.name)}</strong><br/>${latest.lat.toFixed(6)}, ${latest.lng.toFixed(6)}${latest.address ? `<br/>${escapeHtml(latest.address)}` : ''}`,
      { direction: 'top' }
    );
    marker.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      selectUser(u.id);
    });
  }

  if (!state.hasFittedOnce && bounds.length > 0 && !state.selectedUserId) {
    state.hasFittedOnce = true;
    state.map.fitBounds(bounds, { padding: [50, 50], maxZoom: 16 });
  }
}

function haversineMetersAdmin(a, b) {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function calcTotalDistanceAdmin(points) {
  const chrono = [...points].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  let total = 0;
  for (let i = 1; i < chrono.length; i++) {
    const d = haversineMetersAdmin(chrono[i - 1], chrono[i]);
    if (d >= 1.5 && d <= 200000) total += d;
  }
  return Math.round(total);
}

async function selectUser(userId) {
  state.selectedUserId = userId;
  state.selectedPointId = null;
  state.selectedPinId = null;
  state.hasFittedSelectedUser = false;
  state.lastUsersSignature = '';
  state.lastTimelineSignature = '';
  el('adminSidebar')?.classList.add('has-selected-user');
  renderUsersList();
  renderAllUsersMarkers();
  await loadSelectedUserTimeline(state.adminSettings?.autoFitOnSelect !== false);
}

async function loadSelectedUserTimeline(shouldFit = false) {
  if (!state.selectedUserId || !state.authenticated) return;
  const dateParam = state.activeDate || 'all';
  const resp = await fetch(
    `/api/admin/users/${encodeURIComponent(state.selectedUserId)}/timeline?date=${encodeURIComponent(dateParam)}&tzOffset=${new Date().getTimezoneOffset()}`,
    { headers: authHeaders() }
  );
  if (resp.status === 401) {
    showLoginGate('Session expired. Please sign in again.');
    return;
  }
  if (!resp.ok) return;
  const data = await resp.json();
  let mergedPoints = data.points || [];
  let mergedPins = data.pins || [];

  if (data.persistent === false && state.selectedUserId) {
    let bucket = state.ephemeralTimelineCache.get(state.selectedUserId);
    if (!bucket) {
      bucket = { pointsById: new Map(), pinsById: new Map() };
      state.ephemeralTimelineCache.set(state.selectedUserId, bucket);
    }
    for (const p of mergedPoints) if (p?.id) bucket.pointsById.set(p.id, p);
    for (const p of mergedPins) if (p?.id) bucket.pinsById.set(p.id, p);

    mergedPoints = [...bucket.pointsById.values()]
      .filter((p) => {
        if (dateParam === 'all') return true;
        const d = new Date(p.timestamp);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        return key === dateParam;
      })
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    mergedPins = [...bucket.pinsById.values()].sort(
      (a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)
    );
  }

  state.selectedUserTimeline = {
    ...data,
    points: mergedPoints,
    pins: mergedPins,
  };

  const uid = state.selectedUserId;
  const userName = data.user?.name || state.ephemeralUsersMap.get(uid)?.name || uid;
  const userRunning =
    data.persistent === false && state.ephemeralTrackOverrides.has(uid)
      ? state.ephemeralTrackOverrides.get(uid)
      : data.user
        ? data.user.trackingActive !== false
        : state.ephemeralUsersMap.get(uid)?.trackingActive !== false;
  const userMeta = data.user || state.users.find((x) => x.id === uid) || state.ephemeralUsersMap.get(uid) || null;
  const uidCode = userMeta?.userCode || uid;
  const userIntervalSec =
    Number.isFinite(Number(userMeta?.trackIntervalSec)) && Number(userMeta.trackIntervalSec) >= 1
      ? Math.round(Number(userMeta.trackIntervalSec))
      : 5;
  el('adminSidebar')?.classList.add('has-selected-user');
  const activeUserLbl = el('adminActiveUserLabel');
  if (activeUserLbl) {
    activeUserLbl.textContent = formatShortName(userName, 7);
    activeUserLbl.title = userName;
  }
  el('adminTimelineTitle').textContent = `${userName}'s Timeline`;
  el('adminTimelineMeta').textContent = `${mergedPoints.length} fixes • ${data.date === 'all' ? 'All Days' : data.date}`;
  const headerToggleBtn = el('btnAdminToggleSelectedTrack');
  if (headerToggleBtn) {
    headerToggleBtn.classList.remove('hidden', 'mini-btn-stop', 'mini-btn-start');
    headerToggleBtn.classList.add(userRunning ? 'mini-btn-stop' : 'mini-btn-start');
    headerToggleBtn.textContent = userRunning ? '⏹ Stop' : '▶ Start';
    headerToggleBtn.title = userRunning ? `Stop tracking for ${userName}` : `Start tracking for ${userName}`;
  }
  el('btnAdminManageSelectedUser')?.classList.remove('hidden');
  if (el('adminUserDetailsBar')) {
    el('adminUserDetailsBar').classList.remove('hidden');
    if (el('adminDetailCode')) el('adminDetailCode').textContent = uidCode;
    if (el('adminDetailInterval')) {
      el('adminDetailInterval').textContent =
        userIntervalSec >= 60 && userIntervalSec % 60 === 0
          ? `${userIntervalSec / 60} min (${userIntervalSec}s)`
          : `${userIntervalSec}s interval`;
    }
    const layerNames = {
      google_streets: 'Google Maps',
      google_hybrid: 'Google Hybrid',
      google_satellite: 'Google Satellite',
      google_terrain: 'Google Terrain',
      osm: 'OpenStreetMap',
    };
    if (el('adminDetailMapLayer')) {
      el('adminDetailMapLayer').textContent = layerNames[userMeta?.settings?.mapLayer] || 'Google Maps';
    }
    if (el('adminDetailAlerts')) {
      el('adminDetailAlerts').textContent = userMeta?.settings?.toastsEnabled === false ? 'Off' : 'On';
    }
    if (el('adminDetailContact')) el('adminDetailContact').textContent = userMeta?.contact || 'No contact set';
    if (el('adminDetailUpdated')) {
      const ts = userMeta?.latestPoint?.timestamp || userMeta?.updatedAt || '';
      el('adminDetailUpdated').textContent = ts ? formatTime(ts) : '—';
    }
  }
  if (el('adminStatPoints')) el('adminStatPoints').textContent = String(mergedPoints.length);
  if (el('adminStatPins')) el('adminStatPins').textContent = String(mergedPins.length);
  const displayDist = Math.max(
    data.summary?.totalDistanceMeters || 0,
    calcTotalDistanceAdmin(mergedPoints)
  );
  if (el('adminStatDistance')) el('adminStatDistance').textContent = formatDistance(displayDist);

  const tlSig = JSON.stringify({
    uid,
    date: dateParam,
    ptCount: mergedPoints.length,
    topId: mergedPoints[0]?.id || '',
    ptAddressed: mergedPoints.filter((p) => Boolean(p.address)).length,
    pinCount: mergedPins.length,
    topPin: mergedPins[0]?.id || '',
    running: userRunning,
    selPt: state.selectedPointId || '',
    selPin: state.selectedPinId || '',
  });
  if (shouldFit || tlSig !== state.lastTimelineSignature) {
    state.lastTimelineSignature = tlSig;
    renderSelectedUserPins(mergedPins);
    renderSelectedUserTimelineFeed(mergedPoints);
    renderSelectedUserMapPath(mergedPoints, mergedPins, shouldFit);
    if (state.fullViewMode === 'timeline') renderAdminFullViewContent();
  }
}

function createAdminPinCardElement(pin, fromFullscreen = false) {
  const isSelected = state.selectedPinId === pin.id;
  const card = document.createElement('div');
  card.className = `pin-card ${isSelected ? 'selected' : ''}`;
  card.setAttribute('role', 'button');
  card.setAttribute('tabindex', '0');
  card.title = `Click to pin & highlight ${pin.name} on map`;
  card.innerHTML = `
    <div class="pin-card-left">
      <span class="pin-card-icon"><span class="pin-3d-badge is-emerald" aria-hidden="true"></span></span>
      <div style="min-width:0">
        <div class="pin-card-title">${escapeHtml(pin.name)}</div>
        <div class="pin-card-coords">${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}</div>
        ${pin.address ? `<div class="pin-card-addr">${escapeHtml(pin.address)}</div>` : ''}
      </div>
    </div>
    <a class="mini-btn" href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener" style="text-decoration:none;flex-shrink:0;">Maps ↗</a>
  `;
  card.querySelector('a').addEventListener('click', (e) => e.stopPropagation());
  const activate = () => {
    if (fromFullscreen) {
      closeAdminFullView();
      selectAdminPinnedLocation(pin.id);
      return;
    }
    if (state.selectedPinId === pin.id) {
      clearAdminAllSelections();
      return;
    }
    selectAdminPinnedLocation(pin.id);
  };
  card.addEventListener('click', activate);
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate();
    }
  });
  return card;
}

function buildAdminSelectedPinBanner(pin) {
  const coordStr = `${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}`;
  const banner = document.createElement('div');
  banner.className = 'selected-fix-banner is-emerald';
  banner.innerHTML = `
    <div class="selected-fix-banner-head">
      <span class="selected-fix-badge"><span class="pin-3d-badge is-emerald" aria-hidden="true"></span> Selected Pin • ${escapeHtml(pin.name)}</span>
      <div class="segment-actions">
        <a class="mini-btn" href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener" style="text-decoration:none;">Maps ↗</a>
        <button class="mini-btn" type="button" data-clear-selected-pin title="Deselect pin">✕</button>
      </div>
    </div>
    <div class="selected-fix-coords">${coordStr}</div>
    ${pin.address ? `<div class="selected-fix-meta">${escapeHtml(pin.address)}</div>` : ''}
  `;
  banner.querySelector('a').addEventListener('click', (e) => e.stopPropagation());
  banner.querySelector('[data-clear-selected-pin]').addEventListener('click', (e) => {
    e.stopPropagation();
    clearAdminAllSelections();
  });
  return banner;
}

function renderSelectedUserPins(pins) {
  const container = el('adminUserPins');
  if (pins.length === 0) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = '';
  if (state.selectedPinId) {
    const selectedPin = pins.find((p) => p.id === state.selectedPinId);
    if (selectedPin) container.appendChild(buildAdminSelectedPinBanner(selectedPin));
  }
  const ordered = [...pins].sort((a, b) => {
    if (a.id === state.selectedPinId) return -1;
    if (b.id === state.selectedPinId) return 1;
    return 0;
  });
  for (const pin of ordered) {
    container.appendChild(createAdminPinCardElement(pin, false));
  }
}

function clearAdminAllSelections() {
  state.selectedPointId = null;
  state.selectedPinId = null;
  state.keepSelectedPopupOpen = false;
  state.autoPanPopupOnce = false;
  if (state.map && typeof state.map.closePopup === 'function') {
    state.isRebuildingOverlays = true;
    state.map.closePopup();
    state.isRebuildingOverlays = false;
  }
  const pins = state.selectedUserTimeline?.pins || [];
  const points = state.selectedUserTimeline?.points || [];
  renderSelectedUserPins(pins);
  renderSelectedUserTimelineFeed(points);
  renderSelectedUserMapPath(points, pins, false);
  if (state.fullViewMode === 'timeline') renderAdminFullViewContent();
}

function selectAdminPinnedLocation(pinId) {
  state.selectedPinId = pinId;
  state.selectedPointId = null;
  state.keepSelectedPopupOpen = true;
  state.autoPanPopupOnce = false;
  const pins = state.selectedUserTimeline?.pins || [];
  const points = state.selectedUserTimeline?.points || [];
  const pin = pins.find((p) => p.id === pinId);
  if (pin && state.map) state.map.setView([pin.lat, pin.lng], 18, { animate: false });
  renderSelectedUserPins(pins);
  renderSelectedUserTimelineFeed(points);
  renderSelectedUserMapPath(points, pins, false);
  if (el('adminUserPins')) el('adminUserPins').scrollTop = 0;
}

function clearAdminSelectedPoint() {
  clearAdminAllSelections();
}

function selectAdminTimelinePoint(pointId) {
  state.selectedPointId = pointId;
  state.selectedPinId = null;
  state.keepSelectedPopupOpen = true;
  state.autoPanPopupOnce = false;
  const pins = state.selectedUserTimeline?.pins || [];
  const points = state.selectedUserTimeline?.points || [];
  const pt = points.find((p) => p.id === pointId);
  if (pt && state.map) state.map.setView([pt.lat, pt.lng], 18, { animate: false });
  renderSelectedUserPins(pins);
  renderSelectedUserTimelineFeed(points);
  renderSelectedUserMapPath(points, pins, false);
  if (el('adminTimelineFeed')) el('adminTimelineFeed').scrollTop = 0;
}

function buildAdminSelectedFixBanner(pt) {
  const coordStr = `${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}`;
  const banner = document.createElement('div');
  banner.className = 'selected-fix-banner';
  banner.innerHTML = `
    <div class="selected-fix-banner-head">
      <span class="selected-fix-badge"><span class="pin-3d-badge" aria-hidden="true"></span> Pinned Selection • ${formatTime(pt.timestamp)}</span>
      <div class="segment-actions">
        <a class="mini-btn" href="${googleMapsUrl(pt.lat, pt.lng)}" target="_blank" rel="noopener" style="text-decoration:none;">Maps ↗</a>
        <button class="mini-btn" type="button" data-clear-selected title="Clear selection">✕</button>
      </div>
    </div>
    <div class="selected-fix-coords">${coordStr}</div>
    <div class="selected-fix-meta">${pt.accuracy !== null && pt.accuracy !== undefined ? `±${Math.round(pt.accuracy)}m` : ''}${pt.altitude && Number(pt.altitude) > 0 ? ` • ${Number(pt.altitude).toFixed(0)}m alt` : ''}${pt.address ? ` • ${escapeHtml(pt.address)}` : ''}</div>
  `;
  banner.querySelector('a').addEventListener('click', (e) => e.stopPropagation());
  banner.querySelector('[data-clear-selected]').addEventListener('click', (e) => {
    e.stopPropagation();
    clearAdminSelectedPoint();
  });
  return banner;
}

function createAdminTimelineCardElement(pt, idx, fromFullscreen = false) {
  const isSelected = state.selectedPointId === pt.id;
  const card = document.createElement('div');
  card.className = `segment-card ${isSelected ? 'selected' : ''}`;
  card.addEventListener('click', () => {
    if (fromFullscreen) {
      closeAdminFullView();
      selectAdminTimelinePoint(pt.id);
      return;
    }
    if (state.selectedPointId === pt.id) {
      clearAdminAllSelections();
      return;
    }
    selectAdminTimelinePoint(pt.id);
  });

  card.innerHTML = `
    <div class="segment-top">
      <div class="segment-title">${isSelected ? '<span class="pin-3d-badge" aria-hidden="true"></span> ' : ''}${idx === 0 ? 'Latest Position' : 'Tracked Fix'}</div>
      <div class="segment-time">${formatTime(pt.timestamp)}</div>
    </div>
    <div class="segment-coords">
      <span class="coords-copy-wrap">
        <span>${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}</span>
        <button type="button" class="btn-copy-coord-icon" data-copy-pt-coords title="Copy coordinates" aria-label="Copy coordinates">${ADMIN_COPY_SVG}</button>
      </span>
      <a class="mini-btn" href="${googleMapsUrl(pt.lat, pt.lng)}" target="_blank" rel="noopener" style="text-decoration:none;">Maps ↗</a>
    </div>
    <div class="segment-meta">
      <span>${pt.accuracy !== null && pt.accuracy !== undefined ? `±${Math.round(pt.accuracy)}m` : ''}${pt.altitude && Number(pt.altitude) > 0 ? ` • ${Number(pt.altitude).toFixed(0)}m alt` : ''}${pt.address ? ` • ${escapeHtml(pt.address)}` : ''}</span>
    </div>
  `;
  card.querySelector('a').addEventListener('click', (e) => e.stopPropagation());
  card.querySelector('[data-copy-pt-coords]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    copyAdminCoords(pt.lat, pt.lng);
  });
  return card;
}

function renderSelectedUserTimelineFeed(points) {
  const container = el('adminTimelineFeed');
  if (points.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <p>No tracked coordinates for this user on <strong>${escapeHtml(state.activeDate)}</strong>.</p>
      </div>`;
    return;
  }

  container.innerHTML = '';
  const frag = document.createDocumentFragment();
  if (state.selectedPointId) {
    const selectedPt = points.find((p) => p.id === state.selectedPointId);
    if (selectedPt) frag.appendChild(buildAdminSelectedFixBanner(selectedPt));
  }

  const limit = Math.max(60, Number(state.timelineRenderLimit) || 60);
  const visiblePoints = points.slice(0, limit);
  visiblePoints.forEach((pt, idx) => {
    const isLast = idx === visiblePoints.length - 1;
    const isSelected = state.selectedPointId === pt.id;
    const item = document.createElement('div');
    item.className = 'timeline-item';

    const spine = document.createElement('div');
    spine.className = 'spine-col';
    const node = document.createElement('div');
    node.className = 'spine-node';
    node.style.background = isSelected ? '#f59e0b' : '#2563eb';
    node.textContent = idx === 0 ? '●' : '•';
    spine.appendChild(node);
    if (!isLast) {
      const line = document.createElement('div');
      line.className = 'spine-line';
      spine.appendChild(line);
    }

    item.appendChild(spine);
    item.appendChild(createAdminTimelineCardElement(pt, idx, false));
    frag.appendChild(item);
  });

  if (points.length > visiblePoints.length) {
    const remaining = points.length - visiblePoints.length;
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'btn btn-sm btn-ghost';
    moreBtn.style.cssText = 'width:100%;margin-top:8px;justify-content:center;';
    moreBtn.textContent = `Load More Fixes (${remaining} older)`;
    moreBtn.addEventListener('click', () => {
      state.timelineRenderLimit = limit + 100;
      renderSelectedUserTimelineFeed(points);
    });
    frag.appendChild(moreBtn);
  }
  container.appendChild(frag);
}

function renderSelectedUserMapPath(points, pins, shouldFit = false) {
  if (!state.timelineLayer) return;
  state.isRebuildingOverlays = true;
  try {
    state.timelineLayer.clearLayers();
    if (state.selectedPointMarker) {
      state.map.removeLayer(state.selectedPointMarker);
      state.selectedPointMarker = null;
    }

    const chrono = [...points].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const bounds = [];

    if (chrono.length > 1) {
      const latlngs = chrono.map((p) => {
        bounds.push([p.lat, p.lng]);
        return [p.lat, p.lng];
      });
      L.polyline(latlngs, { color: '#2563eb', weight: 4, opacity: 0.85, interactive: false }).addTo(state.timelineLayer);
    } else if (chrono.length === 1) {
      bounds.push([chrono[0].lat, chrono[0].lng]);
    }

    const dotStride = chrono.length > 220 ? Math.ceil(chrono.length / 220) : 1;
    let selectedDotRef = null;
    for (let i = 0; i < chrono.length; i += 1) {
      const pt = chrono[i];
      const isSelected = state.selectedPointId === pt.id;
      if (dotStride > 1 && !isSelected && i !== 0 && i !== chrono.length - 1 && i % dotStride !== 0) {
        continue;
      }
      const dot = L.circleMarker([pt.lat, pt.lng], {
        radius: isSelected ? 7 : 4,
        color: isSelected ? '#ffffff' : '#1d4ed8',
        fillColor: isSelected ? '#f59e0b' : '#60a5fa',
        fillOpacity: 0.9,
        weight: isSelected ? 2.5 : 1.5,
      })
        .bindTooltip(`${formatTime(pt.timestamp)} • ${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}`)
        .addTo(state.timelineLayer);
      dot.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        if (state.selectedPointId === pt.id) clearAdminAllSelections();
        else selectAdminTimelinePoint(pt.id);
      });
      if (isSelected) selectedDotRef = dot;
    }
    if (selectedDotRef) selectedDotRef.bringToFront();

    if (state.selectedPointId) {
      const pt = points.find((p) => p.id === state.selectedPointId);
      if (pt) {
        const pinIcon = L.divIcon({
          className: '',
          html: '<div class="selected-spot-pin"><span class="selected-spot-pulse"></span><span class="selected-spot-pulse ring-2"></span><span class="selected-spot-dot"></span><span class="selected-spot-marker-3d"><span class="selected-spot-teardrop-3d"><span class="selected-spot-3d-core"></span></span></span></div>',
          iconSize: [44, 54],
          iconAnchor: [22, 46],
          popupAnchor: [0, -48],
        });
        state.selectedPointMarker = L.marker([pt.lat, pt.lng], {
          icon: pinIcon,
          zIndexOffset: 1250,
        }).addTo(state.map);

        state.selectedPointMarker.bindPopup(
          `<div class="geo-popup-card">
            <span class="geo-popup-title"><span class="pin-3d-badge" aria-hidden="true"></span>Selected Fix • ${formatTime(pt.timestamp)}</span><br/>
            <code>${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}</code>
            ${pt.address ? `<br/><span>${escapeHtml(pt.address)}</span>` : ''}
            <br/><a href="${googleMapsUrl(pt.lat, pt.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a>
          </div>`,
          { autoClose: false, closeOnClick: false, autoPan: false }
        );
        state.selectedPointMarker.on('popupclose', () => {
          if (!state.isRebuildingOverlays && state.selectedPointId === pt.id) {
            clearAdminAllSelections();
          }
        });
        state.selectedPointMarker.on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          clearAdminAllSelections();
        });
        if (state.keepSelectedPopupOpen) {
          state.autoPanPopupOnce = false;
          state.selectedPointMarker.openPopup();
        }
      }
    }

    for (const pin of pins) {
      bounds.push([pin.lat, pin.lng]);
      const isSelectedPin = state.selectedPinId === pin.id;
      const icon = L.divIcon({
        className: '',
        html: `<div class="selected-spot-pin is-emerald ${isSelectedPin ? 'is-highlighted' : ''}"><span class="selected-spot-pulse"></span><span class="selected-spot-pulse ring-2"></span><span class="selected-spot-dot"></span><span class="selected-spot-marker-3d"><span class="selected-spot-teardrop-3d"><span class="selected-spot-3d-core"></span></span></span></div>`,
        iconSize: [44, 54],
        iconAnchor: [22, 46],
        popupAnchor: [0, -48],
      });
      const marker = L.marker([pin.lat, pin.lng], {
        icon,
        zIndexOffset: isSelectedPin ? 1250 : 900,
      })
        .bindTooltip(`${escapeHtml(pin.name)}${pin.address ? ` • ${escapeHtml(pin.address)}` : ''}`)
        .bindPopup(
          `<div class="geo-popup-card">
            <span class="geo-popup-title"><span class="pin-3d-badge is-emerald" aria-hidden="true"></span>${escapeHtml(pin.name)}</span><br/>
            <code>${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}</code>
            ${pin.address ? `<br/><span>${escapeHtml(pin.address)}</span>` : ''}
            <br/><a href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a>
          </div>`,
          { autoClose: false, closeOnClick: false, autoPan: false }
        )
        .on('popupclose', () => {
          if (!state.isRebuildingOverlays && state.selectedPinId === pin.id) {
            clearAdminAllSelections();
          }
        })
        .on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          if (state.selectedPinId === pin.id) {
            clearAdminAllSelections();
            return;
          }
          selectAdminPinnedLocation(pin.id);
        })
        .addTo(state.timelineLayer);
      if (isSelectedPin && state.keepSelectedPopupOpen) {
        state.autoPanPopupOnce = false;
        marker.openPopup();
      }
    }

    if (shouldFit && !state.hasFittedSelectedUser && bounds.length > 0) {
      state.hasFittedSelectedUser = true;
      state.map.fitBounds(bounds, { padding: [50, 50], maxZoom: 17 });
    }
  } finally {
    state.isRebuildingOverlays = false;
  }
}

function openAdminFullView(mode) {
  if (mode === 'timeline' && !state.selectedUserId) {
    showAdminToast('Select a user first to view their full timeline');
    return;
  }
  state.fullViewMode = mode;
  renderAdminFullViewContent();
  el('adminFullViewModal')?.classList.remove('hidden');
}

function closeAdminFullView() {
  state.fullViewMode = null;
  el('adminFullViewModal')?.classList.add('hidden');
}

function renderAdminFullViewContent() {
  const body = el('adminFullViewBody');
  const titleEl = el('adminFullViewTitle');
  const subEl = el('adminFullViewSubtitle');
  const showAllBtn = el('adminFullViewShowAllBtn');
  if (!body || !titleEl || !subEl) return;

  body.innerHTML = '';
  if (state.fullViewMode === 'users') {
    titleEl.textContent = `Users Live Locations (${state.users.length})`;
    subEl.textContent = 'Click any user to isolate them on the map and inspect their timeline.';
    showAllBtn?.classList.remove('hidden');
    if (state.users.length === 0) {
      body.innerHTML = '<div class="empty-mini">No users or tracked locations recorded yet.</div>';
      return;
    }
    for (const u of state.users) {
      body.appendChild(createAdminUserCardElement(u, true));
    }
    return;
  }

  const data = state.selectedUserTimeline;
  const userName = data?.user?.name || state.selectedUserId || 'User';
  const points = data?.points || [];
  const pins = data?.pins || [];
  titleEl.textContent = `${userName}'s Timeline (${points.length} fixes)`;
  subEl.textContent = 'Click any tracked fix or pinned location to close full screen and pin it on the map.';
  showAllBtn?.classList.add('hidden');

  if (state.selectedPointId) {
    const selectedPt = points.find((p) => p.id === state.selectedPointId);
    if (selectedPt) body.appendChild(buildAdminSelectedFixBanner(selectedPt));
  }

  for (const pin of pins) {
    body.appendChild(createAdminPinCardElement(pin, true));
  }

  if (points.length === 0 && pins.length === 0) {
    body.innerHTML = `<div class="empty-mini">No tracked coordinates for ${escapeHtml(userName)} on ${escapeHtml(state.activeDate)}.</div>`;
    return;
  }

  const frag = document.createDocumentFragment();
  const limit = Math.max(100, Number(state.fullViewRenderLimit) || 100);
  const visiblePoints = points.slice(0, limit);
  visiblePoints.forEach((pt, idx) => {
    frag.appendChild(createAdminTimelineCardElement(pt, idx, true));
  });
  if (points.length > visiblePoints.length) {
    const remaining = points.length - visiblePoints.length;
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'btn btn-sm btn-ghost';
    moreBtn.style.cssText = 'width:100%;margin-top:8px;justify-content:center;';
    moreBtn.textContent = `Load More (${remaining} older)`;
    moreBtn.addEventListener('click', () => {
      state.fullViewRenderLimit = limit + 150;
      renderAdminFullViewContent();
    });
    frag.appendChild(moreBtn);
  }
  body.appendChild(frag);
}

function clearSelectedUser() {
  state.selectedUserId = null;
  state.selectedUserTimeline = null;
  state.selectedPointId = null;
  state.selectedPinId = null;
  state.timelineRenderLimit = 60;
  state.fullViewRenderLimit = 100;
  state.lastUsersSignature = '';
  state.lastTimelineSignature = '';
  state.keepSelectedPopupOpen = false;
  state.autoPanPopupOnce = false;
  state.hasFittedSelectedUser = false;
  if (state.selectedPointMarker) {
    state.map?.removeLayer(state.selectedPointMarker);
    state.selectedPointMarker = null;
  }
  el('adminSidebar')?.classList.remove('has-selected-user');
  el('adminActiveUserLabel').textContent = 'All Users';
  el('adminTimelineTitle').textContent = 'Select a User Timeline';
  el('adminTimelineMeta').textContent = '—';
  el('btnAdminToggleSelectedTrack')?.classList.add('hidden');
  el('btnAdminManageSelectedUser')?.classList.add('hidden');
  el('adminUserDetailsBar')?.classList.add('hidden');
  if (el('adminStatPoints')) el('adminStatPoints').textContent = '0';
  if (el('adminStatPins')) el('adminStatPins').textContent = '0';
  if (el('adminStatDistance')) el('adminStatDistance').textContent = '0 m';
  el('adminUserPins').innerHTML = '<div class="empty-mini">Select a user to inspect pinned places.</div>';
  el('adminTimelineFeed').innerHTML = `
    <div class="empty-state">
      <p>Click any user above to inspect their tracked route, pinned places, and exact lat/lng timeline.</p>
    </div>`;
  state.timelineLayer?.clearLayers();
  renderUsersList();
  state.hasFittedOnce = false;
  renderAllUsersMarkers();
}

function syncAdminDateNavUI() {
  const picker = el('adminDatePicker');
  const overlay = el('adminDateAllOverlay');
  const todayBtn = el('adminTodayDay');
  const allBtn = el('adminAllDays');
  const today = getTodayDateKey();
  const isAll = state.activeDate === 'all';
  if (picker) {
    picker.value = isAll ? '' : state.activeDate;
    picker.classList.toggle('is-all-mode', isAll);
  }
  if (overlay) overlay.classList.toggle('hidden', !isAll);
  if (todayBtn) todayBtn.classList.toggle('is-active', !isAll && state.activeDate === today);
  if (allBtn) allBtn.classList.toggle('is-active', isAll);
}

function setAdminActiveDate(nextDate) {
  state.activeDate = nextDate || getTodayDateKey();
  state.selectedPointId = null;
  syncAdminDateNavUI();
  if (state.selectedUserId) {
    state.hasFittedSelectedUser = false;
    loadSelectedUserTimeline(true);
  }
}

function shiftDate(delta) {
  const base = state.activeDate === 'all' ? getTodayDateKey() : state.activeDate;
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  const next = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  setAdminActiveDate(next);
}

function invalidateAdminMapSize() {
  if (state.map && typeof state.map.invalidateSize === 'function') {
    state.map.invalidateSize({ pan: false });
  }
}

function bindEvents() {
  syncAdminDateNavUI();
  const handleAdminPickerChange = (e) => {
    if (!e.target.value) return;
    setAdminActiveDate(e.target.value);
  };
  el('adminDatePicker').addEventListener('change', handleAdminPickerChange);
  el('adminDatePicker').addEventListener('input', handleAdminPickerChange);
  initDualSidebarResizers({
    workspaceSelector: '.workspace',
    leftSelector: '#adminSidebar',
    leftResizerId: 'sidebarResizer',
    rightSelector: '#adminRightSidebar',
    rightResizerId: 'rightSidebarResizer',
    mapStageSelector: '.map-stage',
    defaultLeftWidth: 420,
    defaultRightWidth: 380,
    onResize: invalidateAdminMapSize,
    onCommitWidths: (widths) => state.layoutDesigner?.setWidths(widths),
  });
  state.layoutDesigner = initLayoutDesigner({
    storageKey: 'geotimeline_admin_layout_v1',
    toggleButtonId: 'btnAdminLayout',
    containerSelector: '#adminSidebar',
    rightContainerSelector: '#adminRightSidebar',
    workspaceSelector: '.workspace',
    mapControlsSelector: '.map-floating-controls',
    cloudScope: 'admin',
    getAuthHeaders: authHeaders,
    onLayoutChange: () => {
      setTimeout(invalidateAdminMapSize, 60);
    },
  });
  const setAdminMenuOpen = (open) => {
    const toggle = el('adminMenuToggle');
    const menu = el('adminMenuDropdown');
    if (menu) menu.classList.toggle('is-open', open);
    if (toggle) toggle.setAttribute('aria-expanded', String(Boolean(open)));
  };

  el('adminMenuToggle')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setAdminMenuOpen(!el('adminMenuDropdown')?.classList.contains('is-open'));
  });

  el('adminMenuDropdown')?.querySelectorAll('a, button').forEach((item) => {
    item.addEventListener('click', () => setAdminMenuOpen(false));
  });

  el('adminPrevDay').addEventListener('click', () => shiftDate(-1));
  el('adminNextDay').addEventListener('click', () => shiftDate(1));
  el('adminTodayDay')?.addEventListener('click', () => setAdminActiveDate(getTodayDateKey()));
  el('adminAllDays').addEventListener('click', () => setAdminActiveDate('all'));
  el('btnShowAllUsers').addEventListener('click', clearSelectedUser);
  el('btnUsersViewAll')?.addEventListener('click', clearSelectedUser);
  el('btnAdminExpandUsers')?.addEventListener('click', () => openAdminFullView('users'));
  el('btnAdminExpandTimeline')?.addEventListener('click', () => openAdminFullView('timeline'));
  el('adminFullViewCloseBtn')?.addEventListener('click', closeAdminFullView);
  el('adminFullViewShowAllBtn')?.addEventListener('click', () => {
    closeAdminFullView();
    clearSelectedUser();
  });
  el('adminFullViewModal')?.addEventListener('click', (e) => {
    if (e.target === el('adminFullViewModal')) closeAdminFullView();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!el('adminUserManageModal')?.classList.contains('hidden')) {
      el('adminUserManageModal')?.classList.add('hidden');
      return;
    }
    if (!el('adminSettingsModal')?.classList.contains('hidden')) {
      el('adminSettingsModal')?.classList.add('hidden');
      return;
    }
    if (el('adminMenuDropdown')?.classList.contains('is-open')) setAdminMenuOpen(false);
    else if (state.fullViewMode) closeAdminFullView();
    else if (state.selectedPointId || state.selectedPinId) clearAdminAllSelections();
  });
  document.addEventListener('click', (e) => {
    const menu = el('adminMenuDropdown');
    const toggle = el('adminMenuToggle');
    if (menu?.classList.contains('is-open') && !menu.contains(e.target) && !toggle?.contains(e.target)) {
      setAdminMenuOpen(false);
    }
  });
  el('btnAdminLogout').addEventListener('click', logoutAdmin);

  const syncAdminSettingsThemeLabel = () => {
    const btn = el('btnAdminSettingsTheme');
    if (!btn) return;
    btn.textContent = state.theme === 'dark' ? '☀ Switch to Light' : '🌙 Switch to Dark';
  };

  const openAdminSettingsModal = () => {
    if (el('adminSettingsSessionText')) {
      el('adminSettingsSessionText').textContent = state.authenticated ? 'Active Authenticated Session' : 'Signed out';
    }
    if (el('adminSettingsPollSelect')) {
      el('adminSettingsPollSelect').value = String(state.adminSettings?.pollMs || 5000);
    }
    if (el('adminSettingsMapLayer')) {
      el('adminSettingsMapLayer').value =
        el('adminLayerSelect')?.value || state.adminSettings?.mapLayer || 'google_streets';
    }
    if (el('adminSettingsAutoFitToggle')) {
      el('adminSettingsAutoFitToggle').checked = state.adminSettings?.autoFitOnSelect !== false;
    }
    syncAdminSettingsThemeLabel();
    el('adminSettingsModal')?.classList.remove('hidden');
  };

  const closeAdminSettingsModal = () => {
    el('adminSettingsModal')?.classList.add('hidden');
  };

  el('btnAdminSettings')?.addEventListener('click', openAdminSettingsModal);
  el('btnCloseAdminSettings')?.addEventListener('click', closeAdminSettingsModal);
  el('btnSaveAdminSettings')?.addEventListener('click', () => {
    closeAdminSettingsModal();
    showAdminToast('Console settings saved.');
  });
  el('adminSettingsModal')?.addEventListener('click', (e) => {
    if (e.target === el('adminSettingsModal')) closeAdminSettingsModal();
  });
  el('btnAdminSettingsLogout')?.addEventListener('click', () => {
    closeAdminSettingsModal();
    logoutAdmin();
  });
  el('adminSettingsPollSelect')?.addEventListener('change', (e) => {
    const ms = Number(e.target.value) || 5000;
    state.adminSettings.pollMs = ms;
    saveAdminSettings();
    scheduleAdminPollTimer();
    showAdminToast(`Refresh interval set to ${Math.round(ms / 1000)}s.`);
  });
  el('adminSettingsMapLayer')?.addEventListener('change', (e) => {
    state.adminSettings.mapLayer = e.target.value;
    saveAdminSettings();
    const sel = el('adminLayerSelect');
    if (sel) {
      sel.value = e.target.value;
      sel.dispatchEvent(new Event('change'));
    }
  });
  el('adminSettingsAutoFitToggle')?.addEventListener('change', (e) => {
    state.adminSettings.autoFitOnSelect = Boolean(e.target.checked);
    saveAdminSettings();
  });
  el('btnAdminSettingsTheme')?.addEventListener('click', () => {
    el('adminThemeToggle')?.click();
    syncAdminSettingsThemeLabel();
  });
  el('btnAdminSettingsResetLayout')?.addEventListener('click', () => {
    state.layoutDesigner?.resetLayout();
    closeAdminSettingsModal();
    showAdminToast('Layout reset to default.');
  });

  const renderAdminManageStatusButtons = () => {
    const running = state.managedUserRunning !== false;
    el('btnAdminManageStatusRun')?.classList.toggle('is-active-running', running);
    el('btnAdminManageStatusStop')?.classList.toggle('is-active-stopped', !running);
  };

  const formatAdminIntervalCaption = (sec) => {
    if (sec >= 60 && sec % 60 === 0) {
      const mins = sec / 60;
      return `Tracking GPS every ${mins} minute${mins === 1 ? '' : 's'} (${sec}s)`;
    }
    if (sec > 60) {
      const mins = Math.floor(sec / 60);
      const rem = sec % 60;
      return `Tracking GPS every ${mins}m ${rem}s (${sec}s)`;
    }
    return `Tracking GPS every ${sec} second${sec === 1 ? '' : 's'}`;
  };

  const getAdminCustomSecondsFromUI = () => {
    const val = Number(el('adminManageCustomSec')?.value);
    const unit = el('adminManageCustomUnit')?.value || 'sec';
    if (!Number.isFinite(val) || val < 1) return null;
    if (unit === 'min') {
      if (val > 60) return null;
      return Math.round(val * 60);
    }
    if (val > 3600) return null;
    return Math.round(val);
  };

  const renderAdminManageIntervalUI = (forceCustom = false) => {
    const sec = Math.max(1, Math.min(3600, Math.round(Number(state.managedUserIntervalSec || 5))));
    const presets = [1, 5, 10, 30];
    const isPreset = presets.includes(sec);
    el('adminManageIntervalPills')?.querySelectorAll('.interval-pill').forEach((btn) => {
      const val = Number(btn.getAttribute('data-admin-interval'));
      const isCustom = btn.getAttribute('data-admin-interval-custom') === 'true';
      btn.classList.toggle('is-active', isCustom ? (forceCustom || !isPreset) : (!forceCustom && val === sec));
    });
    el('adminManageCustomIntervalWrap')?.classList.toggle('hidden', !(forceCustom || !isPreset));
    const unitSel = el('adminManageCustomUnit');
    const valInput = el('adminManageCustomSec');
    const useMinutes =
      state.lastAdminCustomUnit === 'min'
        ? sec >= 60 && sec % 60 === 0
        : state.lastAdminCustomUnit === 'sec'
          ? false
          : sec >= 60 && sec % 60 === 0;
    if (unitSel) unitSel.value = useMinutes ? 'min' : 'sec';
    if (valInput) {
      valInput.max = useMinutes ? '60' : '3600';
      valInput.placeholder = useMinutes ? '1–60' : '1–3600';
      valInput.value = String(useMinutes ? sec / 60 : sec);
    }
    if (el('adminManageIntervalCaption')) {
      el('adminManageIntervalCaption').textContent = formatAdminIntervalCaption(sec);
    }
  };

  window.openAdminUserManageModal = (userId) => {
    const u = state.users.find((x) => x.id === userId) || state.selectedUserTimeline?.user || state.ephemeralUsersMap.get(userId);
    if (!u) return;
    state.managedUserId = u.id;
    state.managedUserRunning = u.trackingActive !== false;
    state.managedUserIntervalSec =
      Number.isFinite(Number(u.trackIntervalSec)) && Number(u.trackIntervalSec) >= 1
        ? Math.min(3600, Math.round(Number(u.trackIntervalSec)))
        : 5;
    state.lastAdminCustomUnit = '';

    const initial = (u.name || 'U').trim()[0].toUpperCase();
    const dot = el('adminManageAvatarDot');
    if (dot) {
      const bg = u.avatarColor || '#2563eb';
      dot.textContent = initial;
      dot.style.background = bg;
      dot.style.color = getContrastTextColor(bg);
    }
    if (el('adminManageHeaderTitle')) el('adminManageHeaderTitle').textContent = u.name || 'User Profile';
    if (el('adminManageHeaderSub')) {
      el('adminManageHeaderSub').textContent = u.userCode ? `${u.userCode} • ${u.id}` : u.id;
    }
    if (el('adminManageUserCode')) el('adminManageUserCode').textContent = u.userCode || '—';
    if (el('adminManageUserId')) el('adminManageUserId').textContent = u.id;
    if (el('adminManageUserCreated')) {
      el('adminManageUserCreated').textContent = u.createdAt ? new Date(u.createdAt).toLocaleString() : '—';
    }
    if (el('adminManageUserUpdated')) {
      const ts = u.updatedAt || u.latestPoint?.timestamp;
      el('adminManageUserUpdated').textContent = ts ? new Date(ts).toLocaleString() : '—';
    }
    if (el('adminManageUserStats')) {
      el('adminManageUserStats').textContent = `${u.pointCount || 0} fixes • ${u.pinCount || 0} pins • ${formatDistance(u.totalDistanceMeters || 0)}`;
    }
    if (el('adminManageUserCoords')) {
      el('adminManageUserCoords').textContent = u.latestPoint
        ? `${u.latestPoint.lat.toFixed(5)}, ${u.latestPoint.lng.toFixed(5)}${u.latestPoint.address ? ` • ${u.latestPoint.address}` : ''}`
        : 'No fixes yet';
    }
    const lastCoordsEl = el('adminManageLastCoords');
    const lastMetaEl = el('adminManageLastMeta');
    const lastMapsBtn = el('btnAdminManageLastMaps');
    const lastCopyBtn = el('btnAdminCopyLastCoords');
    if (u.latestPoint) {
      if (lastCoordsEl) lastCoordsEl.textContent = `${u.latestPoint.lat.toFixed(6)}, ${u.latestPoint.lng.toFixed(6)}`;
      if (lastMetaEl) {
        const addr = u.latestPoint.address ? `${u.latestPoint.address} • ` : '';
        lastMetaEl.textContent = `${addr}${formatTime(u.latestPoint.timestamp)}`;
      }
      if (lastMapsBtn) {
        lastMapsBtn.href = googleMapsUrl(u.latestPoint.lat, u.latestPoint.lng);
        lastMapsBtn.classList.remove('disabled');
      }
      if (lastCopyBtn) {
        lastCopyBtn.classList.remove('hidden');
        lastCopyBtn.dataset.lat = String(u.latestPoint.lat);
        lastCopyBtn.dataset.lng = String(u.latestPoint.lng);
      }
    } else {
      if (lastCoordsEl) lastCoordsEl.textContent = 'No coordinates yet';
      if (lastMetaEl) lastMetaEl.textContent = 'Waiting for GPS fix';
      if (lastMapsBtn) {
        lastMapsBtn.href = '#';
        lastMapsBtn.classList.add('disabled');
      }
      lastCopyBtn?.classList.add('hidden');
    }
    if (el('adminManageUserName')) el('adminManageUserName').value = u.name || '';
    if (el('adminManageUserContact')) el('adminManageUserContact').value = u.contact || '';
    el('adminManageProfileEditBox')?.classList.add('hidden');
    if (el('adminManageUserMapLayer')) el('adminManageUserMapLayer').value = u.settings?.mapLayer || 'google_streets';
    if (el('adminManageUserTheme')) el('adminManageUserTheme').value = u.settings?.theme || '';
    if (el('adminManageUserToasts')) el('adminManageUserToasts').checked = u.settings?.toastsEnabled !== false;

    renderAdminManageStatusButtons();
    renderAdminManageIntervalUI(false);
    el('adminUserManageModal')?.classList.remove('hidden');
  };

  const closeAdminUserManageModal = () => {
    el('adminUserManageModal')?.classList.add('hidden');
  };

  const saveAdminManagedUser = async ({ keepOpen = false } = {}) => {
    const uid = state.managedUserId;
    if (!uid) return;
    const name = (el('adminManageUserName')?.value.trim() || '').slice(0, 15);
    if (name.length < 3) {
      el('adminManageProfileEditBox')?.classList.remove('hidden');
      showAdminToast('User profile name must be at least 3 characters.');
      el('adminManageUserName')?.focus();
      return;
    }
    const contact = el('adminManageUserContact')?.value.trim() || '';
    const customWrapOpen = !el('adminManageCustomIntervalWrap')?.classList.contains('hidden');
    const customSecVal = getAdminCustomSecondsFromUI();
    const trackIntervalSec = customWrapOpen && customSecVal
      ? customSecVal
      : state.managedUserIntervalSec;
    const settingsPayload = {
      mapLayer: el('adminManageUserMapLayer')?.value || 'google_streets',
      toastsEnabled: el('adminManageUserToasts')?.checked !== false,
    };
    const themeVal = el('adminManageUserTheme')?.value || '';
    if (themeVal) settingsPayload.theme = themeVal;

    const btn = el('btnSaveAdminManageUser');
    if (btn && !keepOpen) {
      btn.disabled = true;
      btn.textContent = 'Saving…';
    }
    try {
      const resp = await fetch(`/api/admin/users/${encodeURIComponent(uid)}`, {
        method: 'PATCH',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name,
          contact,
          trackingActive: state.managedUserRunning,
          trackIntervalSec,
          settings: settingsPayload,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        showAdminToast(data.error || 'Could not update user settings.');
        return;
      }
      state.managedUserIntervalSec = trackIntervalSec;
      state.ephemeralTrackOverrides.set(uid, state.managedUserRunning);
      state.lastUsersSignature = '';
      state.lastTimelineSignature = '';
      if (el('adminManageHeaderTitle')) el('adminManageHeaderTitle').textContent = name;
      if (!keepOpen) closeAdminUserManageModal();
      await fetchUsers();
      if (state.selectedUserId === uid) await loadSelectedUserTimeline(false);
      const timeLabel = trackIntervalSec >= 60 && trackIntervalSec % 60 === 0 ? `${trackIntervalSec / 60}m` : `${trackIntervalSec}s`;
      showAdminToast(`Updated ${name}: ${state.managedUserRunning ? 'Running' : 'Stopped'} • ${timeLabel}`);
    } catch {
      showAdminToast('Failed to save user settings.');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Save & Done';
      }
    }
  };

  el('btnAdminToggleProfileEdit')?.addEventListener('click', () => {
    const box = el('adminManageProfileEditBox');
    if (!box) return;
    box.classList.toggle('hidden');
    if (!box.classList.contains('hidden')) el('adminManageUserName')?.focus();
  });
  el('btnCloseAdminManageUser')?.addEventListener('click', closeAdminUserManageModal);
  el('btnCancelAdminManageUser')?.addEventListener('click', closeAdminUserManageModal);
  el('adminUserManageModal')?.addEventListener('click', (e) => {
    if (e.target === el('adminUserManageModal')) closeAdminUserManageModal();
  });
  el('btnAdminManageSelectedUser')?.addEventListener('click', () => {
    if (state.selectedUserId) openAdminUserManageModal(state.selectedUserId);
  });
  el('btnAdminCopyLastCoords')?.addEventListener('click', () => {
    const btn = el('btnAdminCopyLastCoords');
    const lat = Number(btn?.dataset?.lat);
    const lng = Number(btn?.dataset?.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) copyAdminCoords(lat, lng);
  });
  el('btnAdminManageStatusRun')?.addEventListener('click', () => {
    state.managedUserRunning = true;
    renderAdminManageStatusButtons();
  });
  el('btnAdminManageStatusStop')?.addEventListener('click', () => {
    state.managedUserRunning = false;
    renderAdminManageStatusButtons();
  });
  el('adminManageIntervalPills')?.querySelectorAll('.interval-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.getAttribute('data-admin-interval-custom') === 'true') {
        renderAdminManageIntervalUI(true);
        el('adminManageCustomSec')?.focus();
        return;
      }
      const sec = Number(btn.getAttribute('data-admin-interval'));
      if (Number.isFinite(sec) && sec >= 1) {
        state.managedUserIntervalSec = sec;
        renderAdminManageIntervalUI(false);
      }
    });
  });
  el('adminManageCustomUnit')?.addEventListener('change', (e) => {
    const unit = e.target.value;
    state.lastAdminCustomUnit = unit;
    const inp = el('adminManageCustomSec');
    if (inp) {
      inp.max = unit === 'min' ? '60' : '3600';
      inp.placeholder = unit === 'min' ? '1–60' : '1–3600';
      const num = Number(inp.value);
      if (Number.isFinite(num) && num >= 1) {
        if (unit === 'min' && num > 60) {
          inp.value = String(Math.min(60, Math.max(1, Math.round(num / 60))));
        } else if (unit === 'sec' && num <= 60) {
          inp.value = String(Math.min(3600, Math.round(num * 60)));
        }
      }
    }
    const sec = getAdminCustomSecondsFromUI();
    if (sec) {
      state.managedUserIntervalSec = sec;
      if (el('adminManageIntervalCaption')) el('adminManageIntervalCaption').textContent = formatAdminIntervalCaption(sec);
    }
  });
  el('adminManageCustomSec')?.addEventListener('input', () => {
    const inp = el('adminManageCustomSec');
    const unit = el('adminManageCustomUnit')?.value || 'sec';
    const maxVal = unit === 'min' ? 60 : 3600;
    if (inp && Number(inp.value) > maxVal) {
      inp.value = String(maxVal);
      showAdminToast(unit === 'min' ? 'Max tracking time frame is 60 minutes (3600 seconds).' : 'Max tracking time frame is 3600 seconds (60 minutes).');
    }
    const sec = getAdminCustomSecondsFromUI();
    if (sec) {
      state.managedUserIntervalSec = sec;
      if (el('adminManageIntervalCaption')) {
        el('adminManageIntervalCaption').textContent = formatAdminIntervalCaption(sec);
      }
    }
  });
  el('btnAdminApplyCustomInterval')?.addEventListener('click', async () => {
    const unit = el('adminManageCustomUnit')?.value || 'sec';
    state.lastAdminCustomUnit = unit;
    const sec = getAdminCustomSecondsFromUI();
    if (!sec) {
      showAdminToast(unit === 'min' ? 'Enter between 1 and 60 minutes (max 60m).' : 'Enter between 1 and 3600 seconds (max 60m).');
      return;
    }
    state.managedUserIntervalSec = sec;
    renderAdminManageIntervalUI(false);
    await saveAdminManagedUser({ keepOpen: true });
  });
  el('adminManageCustomSec')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') el('btnAdminApplyCustomInterval')?.click();
  });
  el('btnAdminResetUserLayout')?.addEventListener('click', async () => {
    const uid = state.managedUserId;
    if (!uid) return;
    try {
      const resp = await fetch('/api/layout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'tracker', userId: uid, layout: {} }),
      });
      if (resp.ok) showAdminToast('User layout reset to default.');
      else showAdminToast('Could not reset user layout.');
    } catch {
      showAdminToast('Failed to reset user layout.');
    }
  });
  el('btnSaveAdminManageUser')?.addEventListener('click', () => saveAdminManagedUser({ keepOpen: false }));

  el('btnAdminLoginSubmit').addEventListener('click', submitAdminLogin);
  el('btnToggleAdminPwd')?.addEventListener('click', () => {
    const input = el('adminPasswordInput');
    const btn = el('btnToggleAdminPwd');
    if (!input || !btn) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.classList.toggle('is-visible', show);
    btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    btn.setAttribute('title', show ? 'Hide password' : 'Show password');
  });
  el('adminPasswordInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitAdminLogin();
  });
  el('adminIdInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') el('adminPasswordInput').focus();
  });

  el('adminThemeToggle').addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    el('adminThemeToggle').textContent = state.theme === 'dark' ? '☀ Light' : '🌙 Dark';
  });

  el('adminLayerSelect').addEventListener('change', (e) => {
    const layerKey = e.target.value;
    state.adminSettings.mapLayer = layerKey;
    saveAdminSettings();
    if (el('adminSettingsMapLayer')) el('adminSettingsMapLayer').value = layerKey;
    const p = TILE_PROVIDERS[layerKey] || TILE_PROVIDERS.google_streets;
    if (state.tileLayer) state.map.removeLayer(state.tileLayer);
    state.tileLayer = L.tileLayer(p.url, {
      maxZoom: 20,
      subdomains: p.subdomains,
      attribution: p.attribution,
    }).addTo(state.map);
  });

  el('btnAdminFitAll').addEventListener('click', () => {
    state.hasFittedOnce = false;
    state.hasFittedSelectedUser = false;
    if (state.selectedUserId) loadSelectedUserTimeline(true);
    else renderAllUsersMarkers();
  });

  el('toastCloseBtn')?.addEventListener('click', () => {
    clearTimeout(showAdminToast._t);
    el('toast')?.classList.add('hidden');
  });

  document.addEventListener('click', (e) => {
    if (state.selectedPointId || state.selectedPinId) {
      const insideSelectable = e.target.closest(
        '.pin-card, .segment-card, .selected-fix-banner, .leaflet-popup, .leaflet-marker-icon, .leaflet-interactive, .leaflet-control, .fullscreen-sheet, .modal, .toast, #map'
      );
      if (!insideSelectable) {
        clearAdminAllSelections();
      }
    }
  });

  el('btnAdminExportMenu')?.addEventListener('click', openAdminExportModal);
  el('btnTimelineExportPanel')?.addEventListener('click', openAdminExportModal);
  el('btnDismissCloudNotice')?.addEventListener('click', () => {
    state.cloudNoticeDismissed = true;
    el('adminCloudNotice')?.classList.add('hidden');
  });
  el('btnAdminToggleSelectedTrack')?.addEventListener('click', () => {
    const u = state.selectedUserTimeline?.user || state.ephemeralUsersMap.get(state.selectedUserId);
    if (!u?.id) return;
    const currentlyRunning =
      state.persistent === false && state.ephemeralTrackOverrides.has(u.id)
        ? state.ephemeralTrackOverrides.get(u.id)
        : u.trackingActive !== false;
    toggleAdminUserTracking(u.id, u.name, !currentlyRunning);
  });
  el('btnCloseAdminExportModal')?.addEventListener('click', () => {
    el('adminExportModal')?.classList.add('hidden');
  });
  el('adminExportModal')?.addEventListener('click', (e) => {
    if (e.target === el('adminExportModal')) el('adminExportModal')?.classList.add('hidden');
  });
  el('adminExportUserSelect')?.addEventListener('change', updateAdminExportPreview);
  el('adminExportDateSelect')?.addEventListener('change', updateAdminExportPreview);
  el('adminExportFormatsGrid')?.querySelectorAll('[data-export]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const fmt = btn.getAttribute('data-export');
      await exportAdminTimeline(fmt);
    });
  });
}

function getExportUserInfo(userId) {
  if (!userId) return { id: '', name: 'All Users' };
  const found = state.users.find((u) => u.id === userId);
  if (found) return { id: found.id, name: found.name || userId };
  if (state.selectedUserTimeline?.user?.id === userId) {
    return { id: userId, name: state.selectedUserTimeline.user.name || userId };
  }
  return { id: userId, name: userId === 'local_host' ? 'Host Device' : userId };
}

function makeSlug(text) {
  return (
    String(text || 'user')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'user'
  );
}

function updateAdminExportPreview() {
  const userSelect = el('adminExportUserSelect');
  const dateSelect = el('adminExportDateSelect');
  const nameBadge = el('adminExportUserNameBadge');
  const filePreview = el('adminExportFilePreview');
  if (!userSelect || !dateSelect || !nameBadge || !filePreview) return;

  const userInfo = getExportUserInfo(userSelect.value);
  const datePart = dateSelect.value === 'all' ? 'all' : state.activeDate || 'all';
  nameBadge.textContent = userInfo.id ? `User: ${userInfo.name}` : 'All Users';
  filePreview.textContent = `${makeSlug(userInfo.name)}-timeline-${datePart}.(xls / csv / json / geojson / gpx / kml)`;
}

function openAdminExportModal() {
  const userSelect = el('adminExportUserSelect');
  const dateSelect = el('adminExportDateSelect');
  if (!userSelect || !dateSelect) return;

  userSelect.innerHTML = '<option value="">All Users</option>';
  for (const u of state.users) {
    const opt = document.createElement('option');
    opt.value = u.id;
    const code = u.userCode ? ` [${u.userCode}]` : '';
    opt.textContent = `${u.name}${code} (${u.pointCount || 0} fixes)`;
    userSelect.appendChild(opt);
  }
  userSelect.value = state.selectedUserId || '';

  const activeOpt = dateSelect.querySelector('option[value="active"]');
  if (activeOpt) {
    activeOpt.textContent = state.activeDate === 'all' ? 'Current View (All Days)' : `Selected Date (${state.activeDate})`;
  }
  dateSelect.value = state.activeDate === 'all' ? 'all' : 'active';
  el('adminExportProgressWrap')?.classList.add('hidden');
  updateAdminExportPreview();
  el('adminExportModal')?.classList.remove('hidden');
}

async function exportAdminTimeline(format) {
  const userId = el('adminExportUserSelect')?.value ?? (state.selectedUserId || '');
  const dateMode = el('adminExportDateSelect')?.value || 'active';
  const datePart = dateMode === 'all' ? 'all' : state.activeDate || 'all';
  const userInfo = getExportUserInfo(userId);
  const userQuery = userId ? `&userId=${encodeURIComponent(userId)}` : '';
  const url = `/api/export?format=${encodeURIComponent(format)}&date=${encodeURIComponent(datePart)}${userQuery}&tzOffset=${new Date().getTimezoneOffset()}`;
  const extMap = {
    excel: 'xls',
    xls: 'xls',
    xlsx: 'xls',
    csv: 'csv',
    geojson: 'geojson',
    gpx: 'gpx',
    kml: 'kml',
    json: 'json',
  };
  const ext = extMap[format] || 'json';
  const filename = `${makeSlug(userInfo.name)}-timeline-${datePart}.${ext}`;

  const progressWrap = el('adminExportProgressWrap');
  const progressText = el('adminExportProgressText');
  const exportBtn = el('btnAdminExportMenu');
  const toastEl = el('toast');

  if (progressWrap && progressText) {
    progressText.textContent = `Downloading ${userInfo.name} (${ext.toUpperCase()})…`;
    progressWrap.classList.remove('hidden');
  }
  if (exportBtn) {
    exportBtn.classList.remove('is-exported');
    exportBtn.classList.add('is-exporting');
    exportBtn.textContent = '⏳ Exporting…';
  }
  toastEl?.classList.add('is-downloading');
  showAdminToast(`Downloading ${filename}…`);

  try {
    const [resp] = await Promise.all([
      fetch(url),
      new Promise((r) => setTimeout(r, 500)),
    ]);
    if (!resp.ok) throw new Error('Export failed');
    const blob = await resp.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 15000);
    toastEl?.classList.remove('is-downloading');
    if (progressWrap && progressText) {
      progressText.textContent = `Downloaded ${filename}`;
      setTimeout(() => progressWrap.classList.add('hidden'), 1400);
    }
    if (exportBtn) {
      exportBtn.classList.remove('is-exporting');
      exportBtn.classList.add('is-exported');
      exportBtn.textContent = '✓ Exported';
      setTimeout(() => {
        exportBtn.classList.remove('is-exported');
        exportBtn.textContent = '⬇ Export';
      }, 1800);
    }
    showAdminToast(`Downloaded ${filename} (${userInfo.name})`);
  } catch {
    toastEl?.classList.remove('is-downloading');
    progressWrap?.classList.add('hidden');
    if (exportBtn) {
      exportBtn.classList.remove('is-exporting');
      exportBtn.textContent = '⬇ Export';
    }
    showAdminToast('Export failed');
  }
}

function scheduleAdminPollTimer() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  const pollMs = state.adminSettings?.pollMs || 5000;
  state.pollTimer = setInterval(async () => {
    if (document.visibilityState !== 'visible') return;
    await fetchUsers();
    if (state.selectedUserId) await loadSelectedUserTimeline(false);
  }, pollMs);
}

async function startAdminPolling() {
  await fetchUsers();
  scheduleAdminPollTimer();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.authenticated) {
    fetchUsers();
    if (state.selectedUserId) loadSelectedUserTimeline(false);
  }
});

(async function boot() {
  if (state.adminSettings?.mapLayer && el('adminLayerSelect')) {
    el('adminLayerSelect').value = state.adminSettings.mapLayer;
  }
  initMap();
  bindEvents();
  const valid = await verifyExistingSession();
  if (valid) {
    state.authenticated = true;
    el('btnAdminLogout').classList.remove('hidden');
    state.layoutDesigner?.loadFromCloud();
    await startAdminPolling();
  } else {
    showLoginGate();
  }
})();
