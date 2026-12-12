/* global L */

const ADMIN_TOKEN_KEY = 'geotimeline_admin_token';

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
  openSelectedPopupOnce: false,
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

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function googleMapsUrl(lat, lng) {
  return `https://www.google.com/maps?q=${Number(lat).toFixed(7)},${Number(lng).toFixed(7)}`;
}

function showAdminToast(msg) {
  const toast = el('toast');
  const msgEl = el('toastMsg');
  if (!toast || !msgEl) return;
  msgEl.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(showAdminToast._t);
  showAdminToast._t = setTimeout(() => toast.classList.add('hidden'), 4500);
}

function showAdminConfirmPop(msg) {
  return new Promise((resolve) => {
    const box = el('confirmToast');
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
    msgEl.textContent = msg;
    box.classList.remove('hidden');

    const cleanup = (result) => {
      box.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      resolve(result);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
  });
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
  if (state.selectedUserId === userId) {
    clearSelectedUser();
  }
  await fetchUsers();
  showAdminToast(`Deleted user "${userName}"`);
}

function authHeaders() {
  return state.adminToken ? { Authorization: `Bearer ${state.adminToken}` } : {};
}

function showLoginGate(message = '') {
  state.authenticated = false;
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  el('btnAdminLogout').classList.add('hidden');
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

  if (!id || !password) {
    showAdminToast('Enter both Access ID and Password.');
    return;
  }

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

  await startAdminPolling();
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
  const provider = TILE_PROVIDERS.google_streets;
  state.map = L.map('map', { zoomControl: true, attributionControl: false }).setView([17.4259, 78.3264], 13);
  state.tileLayer = L.tileLayer(provider.url, {
    maxZoom: 20,
    subdomains: provider.subdomains,
    attribution: provider.attribution,
  }).addTo(state.map);
  state.usersLayer = L.layerGroup().addTo(state.map);
  state.timelineLayer = L.layerGroup().addTo(state.map);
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
  state.users = data.users || [];

  el('adminUserCount').textContent = String(state.users.length);
  const totalPts = state.users.reduce((sum, u) => sum + (u.pointCount || 0), 0);
  el('adminPointCount').textContent = String(totalPts);

  renderUsersList();
  renderAllUsersMarkers();
  if (state.fullViewMode === 'users') renderAdminFullViewContent();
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
  card.innerHTML = `
    <div class="admin-user-head">
      <div class="admin-user-ident">
        <span class="profile-avatar-dot" style="background:${escapeHtml(u.avatarColor || '#2563eb')}">${escapeHtml(initial)}</span>
        <div style="min-width:0">
          <div class="admin-user-name">${escapeHtml(u.name)}</div>
          <div class="tiny-meta">${u.contact ? escapeHtml(u.contact) : `${u.pointCount} fixes • ${u.pinCount} pins`}</div>
        </div>
      </div>
      <div class="segment-actions">
        ${latest ? `<a class="mini-btn" href="${googleMapsUrl(latest.lat, latest.lng)}" target="_blank" rel="noopener" style="text-decoration:none;">Maps ↗</a>` : ''}
        <button class="mini-btn mini-btn-danger" type="button" data-del-user="${escapeHtml(u.id)}" title="Delete user and all their history">✕</button>
      </div>
    </div>
    <div class="admin-user-coords">
      <span>${coordStr}</span>
      <span class="tiny-meta">${latest ? formatTime(latest.timestamp) : ''}</span>
    </div>
    ${latest?.address ? `<div class="tiny-meta">${escapeHtml(latest.address)}</div>` : ''}
  `;

  const link = card.querySelector('a');
  if (link) link.addEventListener('click', (e) => e.stopPropagation());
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
      html: `<div class="admin-map-avatar ${isSelected ? 'selected' : ''}" style="background:${escapeHtml(u.avatarColor || '#2563eb')}">${escapeHtml(initial)}</div>`,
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
    marker.on('click', () => selectUser(u.id));
  }

  if (!state.hasFittedOnce && bounds.length > 0 && !state.selectedUserId) {
    state.hasFittedOnce = true;
    state.map.fitBounds(bounds, { padding: [50, 50], maxZoom: 16 });
  }
}

async function selectUser(userId) {
  state.selectedUserId = userId;
  state.selectedPointId = null;
  state.selectedPinId = null;
  state.hasFittedSelectedUser = false;
  renderUsersList();
  renderAllUsersMarkers();
  await loadSelectedUserTimeline(true);
}

async function loadSelectedUserTimeline(shouldFit = false) {
  if (!state.selectedUserId || !state.authenticated) return;
  const dateParam = state.activeDate || 'all';
  const resp = await fetch(
    `/api/admin/users/${encodeURIComponent(state.selectedUserId)}/timeline?date=${encodeURIComponent(dateParam)}`,
    { headers: authHeaders() }
  );
  if (resp.status === 401) {
    showLoginGate('Session expired. Please sign in again.');
    return;
  }
  if (!resp.ok) return;
  const data = await resp.json();
  state.selectedUserTimeline = data;

  const userName = data.user?.name || state.selectedUserId;
  el('adminActiveUserLabel').textContent = userName;
  el('adminTimelineTitle').textContent = `${userName}'s Timeline`;
  el('adminTimelineMeta').textContent = `${data.points.length} fixes • ${data.date}`;

  renderSelectedUserPins(data.pins || []);
  renderSelectedUserTimelineFeed(data.points || []);
  renderSelectedUserMapPath(data.points || [], data.pins || [], shouldFit);
  if (state.fullViewMode === 'timeline') renderAdminFullViewContent();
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
      <span class="pin-card-icon">📌</span>
      <div style="min-width:0">
        <div class="pin-card-title">${isSelected ? '📍 ' : ''}${escapeHtml(pin.name)}</div>
        <div class="pin-card-coords">${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}</div>
      </div>
    </div>
    <a class="mini-btn" href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener" style="text-decoration:none;flex-shrink:0;">Maps ↗</a>
  `;
  card.querySelector('a').addEventListener('click', (e) => e.stopPropagation());
  const activate = () => {
    if (fromFullscreen) closeAdminFullView();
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

function renderSelectedUserPins(pins) {
  const container = el('adminUserPins');
  if (pins.length === 0) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = '';
  const ordered = [...pins].sort((a, b) => {
    if (a.id === state.selectedPinId) return -1;
    if (b.id === state.selectedPinId) return 1;
    return 0;
  });
  for (const pin of ordered) {
    container.appendChild(createAdminPinCardElement(pin, false));
  }
}

function selectAdminPinnedLocation(pinId) {
  state.selectedPinId = pinId;
  state.selectedPointId = null;
  state.openSelectedPopupOnce = true;
  const pins = state.selectedUserTimeline?.pins || [];
  const points = state.selectedUserTimeline?.points || [];
  renderSelectedUserPins(pins);
  renderSelectedUserTimelineFeed(points);
  renderSelectedUserMapPath(points, pins, false);
  if (el('adminUserPins')) el('adminUserPins').scrollTop = 0;

  const pin = pins.find((p) => p.id === pinId);
  if (pin && state.map) state.map.setView([pin.lat, pin.lng], 18, { animate: true });
}

function clearAdminSelectedPoint() {
  state.selectedPointId = null;
  const pins = state.selectedUserTimeline?.pins || [];
  const points = state.selectedUserTimeline?.points || [];
  renderSelectedUserTimelineFeed(points);
  renderSelectedUserMapPath(points, pins, false);
  if (state.fullViewMode === 'timeline') renderAdminFullViewContent();
}

function selectAdminTimelinePoint(pointId) {
  state.selectedPointId = pointId;
  state.selectedPinId = null;
  state.openSelectedPopupOnce = true;
  const pins = state.selectedUserTimeline?.pins || [];
  const points = state.selectedUserTimeline?.points || [];
  renderSelectedUserPins(pins);
  renderSelectedUserTimelineFeed(points);
  renderSelectedUserMapPath(points, pins, false);
  if (el('adminTimelineFeed')) el('adminTimelineFeed').scrollTop = 0;

  const pt = points.find((p) => p.id === pointId);
  if (pt && state.map) state.map.setView([pt.lat, pt.lng], 18, { animate: true });
}

function buildAdminSelectedFixBanner(pt) {
  const coordStr = `${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}`;
  const banner = document.createElement('div');
  banner.className = 'selected-fix-banner';
  banner.innerHTML = `
    <div class="selected-fix-banner-head">
      <span class="selected-fix-badge">📍 Pinned Selection • ${formatTime(pt.timestamp)}</span>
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
    if (fromFullscreen) closeAdminFullView();
    selectAdminTimelinePoint(pt.id);
  });

  card.innerHTML = `
    <div class="segment-top">
      <div class="segment-title">${isSelected ? '📌 ' : ''}${idx === 0 ? 'Latest Position' : 'Tracked Fix'}</div>
      <div class="segment-time">${formatTime(pt.timestamp)}</div>
    </div>
    <div class="segment-coords">
      <span>${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}</span>
      <a class="mini-btn" href="${googleMapsUrl(pt.lat, pt.lng)}" target="_blank" rel="noopener" style="text-decoration:none;">Maps ↗</a>
    </div>
    <div class="segment-meta">
      <span>${pt.accuracy !== null && pt.accuracy !== undefined ? `±${Math.round(pt.accuracy)}m` : ''}${pt.altitude && Number(pt.altitude) > 0 ? ` • ${Number(pt.altitude).toFixed(0)}m alt` : ''}${pt.address ? ` • ${escapeHtml(pt.address)}` : ''}</span>
    </div>
  `;
  card.querySelector('a').addEventListener('click', (e) => e.stopPropagation());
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
  if (state.selectedPointId) {
    const selectedPt = points.find((p) => p.id === state.selectedPointId);
    if (selectedPt) container.appendChild(buildAdminSelectedFixBanner(selectedPt));
  }

  points.forEach((pt, idx) => {
    const isLast = idx === points.length - 1;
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
    container.appendChild(item);
  });
}

function renderSelectedUserMapPath(points, pins, shouldFit = false) {
  if (!state.timelineLayer) return;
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
    L.polyline(latlngs, { color: '#2563eb', weight: 4, opacity: 0.85 }).addTo(state.timelineLayer);
  } else if (chrono.length === 1) {
    bounds.push([chrono[0].lat, chrono[0].lng]);
  }

  for (const pt of chrono) {
    const isSelected = state.selectedPointId === pt.id;
    const dot = L.circleMarker([pt.lat, pt.lng], {
      radius: isSelected ? 7 : 4,
      color: isSelected ? '#ffffff' : '#1d4ed8',
      fillColor: isSelected ? '#f59e0b' : '#60a5fa',
      fillOpacity: 0.9,
      weight: isSelected ? 2.5 : 1.5,
    })
      .bindTooltip(`${formatTime(pt.timestamp)} • ${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}`)
      .addTo(state.timelineLayer);
    dot.on('click', () => selectAdminTimelinePoint(pt.id));
  }

  if (state.selectedPointId) {
    const pt = points.find((p) => p.id === state.selectedPointId);
    if (pt) {
      const pinIcon = L.divIcon({
        className: '',
        html: '<div class="selected-spot-pin"><span class="selected-spot-pulse"></span><span class="selected-spot-teardrop"></span></div>',
        iconSize: [36, 44],
        iconAnchor: [18, 34],
        popupAnchor: [0, -32],
      });
      state.selectedPointMarker = L.marker([pt.lat, pt.lng], {
        icon: pinIcon,
        zIndexOffset: 1250,
      }).addTo(state.map);

      state.selectedPointMarker.bindPopup(
        `<div style="font-size:12px;line-height:1.45;">
          <strong>📍 Selected Fix • ${formatTime(pt.timestamp)}</strong><br/>
          <code>${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}</code>
          ${pt.address ? `<br/><span>${escapeHtml(pt.address)}</span>` : ''}
          <br/><a href="${googleMapsUrl(pt.lat, pt.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a>
        </div>`
      );
      if (state.openSelectedPopupOnce) {
        state.openSelectedPopupOnce = false;
        state.selectedPointMarker.openPopup();
      }
    }
  }

  for (const pin of pins) {
    bounds.push([pin.lat, pin.lng]);
    const isSelectedPin = state.selectedPinId === pin.id;
    const icon = L.divIcon({
      className: '',
      html: `<div class="visit-pin-badge ${isSelectedPin ? 'is-highlighted' : ''}" style="background:${isSelectedPin ? '#059669' : '#10b981'};">📌</div>`,
      iconSize: [28, 28],
      iconAnchor: [14, 14],
      popupAnchor: [0, -14],
    });
    const marker = L.marker([pin.lat, pin.lng], {
      icon,
      zIndexOffset: isSelectedPin ? 1200 : 900,
    })
      .bindTooltip(`${escapeHtml(pin.name)} — Click to open Maps`)
      .bindPopup(
        `<div style="font-size:12px;line-height:1.45;">
          <strong>📌 ${escapeHtml(pin.name)}</strong><br/>
          <code>${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}</code><br/>
          <a href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a>
        </div>`
      )
      .on('click', () => window.open(googleMapsUrl(pin.lat, pin.lng), '_blank', 'noopener'))
      .addTo(state.timelineLayer);
    if (isSelectedPin && state.openSelectedPopupOnce) {
      state.openSelectedPopupOnce = false;
      marker.openPopup();
    }
  }

  if (shouldFit && !state.hasFittedSelectedUser && bounds.length > 0) {
    state.hasFittedSelectedUser = true;
    state.map.fitBounds(bounds, { padding: [50, 50], maxZoom: 17 });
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

  points.forEach((pt, idx) => {
    body.appendChild(createAdminTimelineCardElement(pt, idx, true));
  });
}

function clearSelectedUser() {
  state.selectedUserId = null;
  state.selectedUserTimeline = null;
  state.selectedPointId = null;
  state.selectedPinId = null;
  state.hasFittedSelectedUser = false;
  if (state.selectedPointMarker) {
    state.map?.removeLayer(state.selectedPointMarker);
    state.selectedPointMarker = null;
  }
  el('adminActiveUserLabel').textContent = 'All Users';
  el('adminTimelineTitle').textContent = 'Select a User Timeline';
  el('adminTimelineMeta').textContent = '—';
  el('adminUserPins').innerHTML = '';
  el('adminTimelineFeed').innerHTML = `
    <div class="empty-state">
      <p>Click any user above to inspect their tracked route, pinned places, and exact lat/lng timeline.</p>
    </div>`;
  state.timelineLayer?.clearLayers();
  renderUsersList();
  state.hasFittedOnce = false;
  renderAllUsersMarkers();
}

function shiftDate(delta) {
  const base = state.activeDate === 'all' ? getTodayDateKey() : state.activeDate;
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  state.activeDate = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  el('adminDatePicker').value = state.activeDate;
  if (state.selectedUserId) {
    state.hasFittedSelectedUser = false;
    loadSelectedUserTimeline(true);
  }
}

function bindEvents() {
  el('adminDatePicker').value = state.activeDate;
  el('adminDatePicker').addEventListener('change', (e) => {
    state.activeDate = e.target.value || getTodayDateKey();
    if (state.selectedUserId) {
      state.hasFittedSelectedUser = false;
      loadSelectedUserTimeline(true);
    }
  });
  el('adminPrevDay').addEventListener('click', () => shiftDate(-1));
  el('adminNextDay').addEventListener('click', () => shiftDate(1));
  el('adminAllDays').addEventListener('click', () => {
    state.activeDate = 'all';
    if (state.selectedUserId) {
      state.hasFittedSelectedUser = false;
      loadSelectedUserTimeline(true);
    }
  });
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
    if (e.key === 'Escape' && state.fullViewMode) closeAdminFullView();
  });
  el('btnAdminLogout').addEventListener('click', logoutAdmin);

  el('btnAdminLoginSubmit').addEventListener('click', submitAdminLogin);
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
    const p = TILE_PROVIDERS[e.target.value] || TILE_PROVIDERS.google_streets;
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
}

async function startAdminPolling() {
  await fetchUsers();
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    await fetchUsers();
    if (state.selectedUserId) await loadSelectedUserTimeline(false);
  }, 3000);
}

(async function boot() {
  initMap();
  bindEvents();
  const valid = await verifyExistingSession();
  if (valid) {
    state.authenticated = true;
    el('btnAdminLogout').classList.remove('hidden');
    await startAdminPolling();
  } else {
    showLoginGate();
  }
})();
