/* global L, google */
import { queuePendingPoint, initBackgroundResilience } from './bg-tracker.js';
import { initLayoutDesigner, initDualSidebarResizers } from './layout-designer.js?v=64';

const CATEGORY_ICONS = {
  pin: '📍',
  home: '🏠',
  work: '💼',
  cafe: '☕',
  park: '🌳',
  shop: '🛍️',
  transit: '🚆',
};

const TILE_PROVIDERS = {
  google_streets: {
    label: 'Google Maps',
    url: 'https://mt{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
    subdomains: '0123',
    attribution: '&copy; Google Maps',
  },
  google_hybrid: {
    label: 'Google Hybrid',
    url: 'https://mt{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
    subdomains: '0123',
    attribution: '&copy; Google Maps',
  },
  google_satellite: {
    label: 'Google Satellite',
    url: 'https://mt{s}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}',
    subdomains: '0123',
    attribution: '&copy; Google Maps',
  },
  google_terrain: {
    label: 'Google Terrain',
    url: 'https://mt{s}.google.com/vt/lyrs=p&x={x}&y={y}&z={z}',
    subdomains: '0123',
    attribution: '&copy; Google Maps',
  },
  osm: {
    label: 'OpenStreetMap',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    subdomains: 'abc',
    attribution: '&copy; OpenStreetMap contributors',
  },
};

const GOOGLE_DARK_STYLE = [
  { elementType: 'geometry', stylers: [{ color: '#172033' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#172033' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#8b9bb4' }] },
  { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#24324a' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#0b1322' }] },
];

const state = {
  activeDate: getTodayDateKey(),
  points: [], // newest-first tracked coordinates for display
  chronologicalPoints: [], // oldest-first for polyline
  pins: [],
  summary: null,
  selectedPointId: null,
  selectedPinId: null,
  keepSelectedPopupOpen: false,
  autoPanPopupOnce: false,
  isRebuildingOverlays: false,
  timelineRenderLimit: 60,
  fullViewRenderLimit: 100,
  fullViewMode: null,
  theme: 'dark',
  watchId: null,
  gpsPollTimer: null,
  nextTickTargetAt: 0,
  latestSensorPos: null,
  latestSensorReceivedAt: 0,
  browserGpsActive: false,
  locationPermissionState: 'unknown',
  trackingActive: true,
  lastBrowserFix: null,
  lastFixRecordedAt: 0,
  lastGpsCallbackAt: 0,
  lastGeoLookupCoords: null,
  livePosition: null,
  hasCenteredInitially: false,
  lastCustomIntervalUnit: '',
  config: { googleMapsApiKey: '', useGoogleJsSdk: false },
  mapMode: 'canvas', // 'google' | 'leaflet' | 'canvas'
  hasLeaflet: typeof window.L !== 'undefined',
  map: null,
  tileLayer: null,
  routeLayerGroup: null,
  googleOverlays: [],
  liveMarker: null,
  liveAccuracyCircle: null,
  selectedMarker: null,
  geocodeCache: new Map(),
  elevationCache: new Map(),
  profile: null,
  selectedProfileColor: '#2563eb',
  deferredInstallPrompt: null,
  layoutDesigner: null,
  pollTimer: null,
  trackerSettings: loadTrackerSettings(),
};

const TRACKER_SETTINGS_KEY = 'geotimeline_tracker_settings_v1';

function loadTrackerSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem('geotimeline_tracker_settings_v1') || '{}');
    let trackIntervalSec = Number(raw.trackIntervalSec);
    if (!Number.isFinite(trackIntervalSec) || trackIntervalSec < 1) {
      if (raw.syncMode === 'realtime') trackIntervalSec = 3;
      else if (raw.syncMode === 'saver') trackIntervalSec = 15;
      else trackIntervalSec = 5;
    }
    trackIntervalSec = Math.min(3600, Math.max(1, Math.round(trackIntervalSec)));
    return {
      trackIntervalSec,
      mapLayer: typeof raw.mapLayer === 'string' && raw.mapLayer ? raw.mapLayer : '',
      toastsEnabled: raw.toastsEnabled !== false,
    };
  } catch {
    return { trackIntervalSec: 5, mapLayer: '', toastsEnabled: true };
  }
}

function saveTrackerSettings() {
  try {
    localStorage.setItem(TRACKER_SETTINGS_KEY, JSON.stringify(state.trackerSettings));
  } catch {
    // Ignore storage quota errors
  }
}

async function saveTrackerSettingsToServer() {
  if (!state.profile?.id) return;
  try {
    const resp = await fetch(`/api/users/${encodeURIComponent(state.profile.id)}/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trackIntervalSec: state.trackerSettings.trackIntervalSec || 5,
        settings: {
          mapLayer: state.trackerSettings.mapLayer || el('leafletLayerSelect')?.value || 'google_streets',
          toastsEnabled: state.trackerSettings.toastsEnabled !== false,
          theme: state.theme,
        },
      }),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.user) {
        state.profile = { ...state.profile, ...data.user };
        saveActiveTabProfile(state.profile);
      }
    }
  } catch {
    // Ignore transient network errors
  }
}

function getTrackerPollIntervalMs() {
  const sec = Math.max(1, Math.min(3600, Number(state.trackerSettings?.trackIntervalSec || 5)));
  if (sec <= 3) return 2500;
  if (sec <= 10) return Math.max(3000, sec * 1000);
  return 15000;
}

function syncNativeAndroidBridge() {
  const bridge = window.GeoTimelineNative;
  if (!bridge || typeof bridge.syncSession !== 'function') return;
  try {
    bridge.syncSession(
      JSON.stringify({
        apiBaseUrl: window.location.origin,
        userId: state.profile?.id || '',
        userName: state.profile?.name || '',
        trackingActive: Boolean(state.trackingActive && state.profile?.id),
        trackIntervalSec: Math.max(1, Math.min(3600, Number(state.trackerSettings?.trackIntervalSec || 5))),
      })
    );
  } catch {
    // Ignore native bridge mismatch
  }
}

function restartTrackerPollTimer() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  const pollMs = getTrackerPollIntervalMs();
  state.pollTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    loadTimeline(true).catch(() => { });
  }, pollMs);
}

const el = (id) => document.getElementById(id);

function getTodayDateKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatTime(iso) {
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

function formatDMS(lat, lng) {
  const part = (val, pos, neg) => {
    const hem = val >= 0 ? pos : neg;
    const abs = Math.abs(val);
    const deg = Math.floor(abs);
    const minF = (abs - deg) * 60;
    const min = Math.floor(minF);
    const sec = ((minF - min) * 60).toFixed(1);
    return `${deg}°${min}'${sec}"${hem}`;
  };
  return `${part(lat, 'N', 'S')} ${part(lng, 'E', 'W')}`;
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg, options = {}) {
  if (state.trackerSettings?.toastsEnabled === false && !options.force) return;
  const toast = el('toast');
  const msgEl = el('toastMsg');
  if (!toast || !msgEl) return;
  msgEl.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add('hidden'), 4500);
}

function hideToast() {
  clearTimeout(showToast._t);
  el('toast')?.classList.add('hidden');
}

function showConfirmPop(msg, options = {}) {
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
    hideToast();
    const isLogout = options.mode === 'logout';
    box.classList.remove('is-confirming-yes', 'is-confirming-no', 'is-logout-mode');
    if (isLogout) box.classList.add('is-logout-mode');
    if (titleEl) titleEl.textContent = options.title || (isLogout ? 'Sign Out' : 'Confirm Delete');
    okBtn.textContent = options.confirmText || (isLogout ? 'Yes, Logout' : 'Yes, Delete');
    cancelBtn.textContent = options.cancelText || 'No';
    okBtn.classList.toggle('btn-toast-danger', !isLogout);
    okBtn.classList.toggle('btn-primary', isLogout);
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

async function copyCoordinates(lat, lng) {
  const text = `${Number(lat).toFixed(6)}, ${Number(lng).toFixed(6)}`;
  try {
    await navigator.clipboard.writeText(text);
    showToast(`Copied ${text}`);
  } catch {
    showToast(`Coordinates: ${text}`);
  }
}

function googleMapsUrl(lat, lng) {
  return `https://www.google.com/maps?q=${Number(lat).toFixed(7)},${Number(lng).toFixed(7)}`;
}

function findSpatialProximityValue(cacheMap, lat, lng, thresholdDeg) {
  for (const [key, val] of cacheMap.entries()) {
    const [kLat, kLng] = key.split(',').map(Number);
    if (Math.abs(lat - kLat) <= thresholdDeg && Math.abs(lng - kLng) <= thresholdDeg) {
      return val;
    }
  }
  return undefined;
}

async function lookupElevation(lat, lng) {
  const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
  if (state.elevationCache.has(key)) return state.elevationCache.get(key);
  const nearVal = findSpatialProximityValue(state.elevationCache, lat, lng, 0.0005);
  if (nearVal !== undefined) return nearVal;
  try {
    const resp = await fetch(`/api/elevation?lat=${lat}&lng=${lng}`);
    if (!resp.ok) return null;
    const data = await resp.json();
    if (Number.isFinite(data.elevation)) {
      state.elevationCache.set(key, data.elevation);
      return data.elevation;
    }
    return null;
  } catch {
    return null;
  }
}

async function reverseGeocode(lat, lng) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  if (state.geocodeCache.has(key)) return state.geocodeCache.get(key);
  const nearAddr = findSpatialProximityValue(state.geocodeCache, lat, lng, 0.00045);
  if (nearAddr) return nearAddr;

  if (state.config.googleMapsApiKey) {
    try {
      const resp = await fetch(`/api/geocode?lat=${lat}&lng=${lng}`);
      if (resp.ok) {
        const data = await resp.json();
        const label = data.shortName || data.address || '';
        if (label) {
          state.geocodeCache.set(key, label);
          return label;
        }
      }
    } catch {
      // Fallback to Nominatim
    }
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const resp = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}`,
      { signal: controller.signal }
    );
    clearTimeout(timer);
    if (!resp.ok) return '';
    const data = await resp.json();
    const shortName =
      data.name ||
      [data.address?.road, data.address?.suburb || data.address?.city]
        .filter(Boolean)
        .join(', ') ||
      data.display_name?.split(',').slice(0, 2).join(',') ||
      '';
    if (shortName) state.geocodeCache.set(key, shortName);
    return shortName;
  } catch {
    return '';
  }
}

// ---------------- Map Setup ----------------

function getSelectedTileProvider() {
  const key = el('leafletLayerSelect')?.value || 'google_streets';
  return TILE_PROVIDERS[key] || TILE_PROVIDERS.google_streets;
}

function clearPreviousMapInstance() {
  state.liveMarker = null;
  state.liveAccuracyCircle = null;
  state.selectedMarker = null;
  state.googleOverlays = [];
  if (state.map && state.mapMode === 'leaflet' && typeof state.map.remove === 'function') {
    state.map.remove();
  }
  state.map = null;
  el('map').innerHTML = '';
}

function loadGoogleMapsScript(apiKey) {
  return new Promise((resolve, reject) => {
    if (window.google?.maps) {
      resolve();
      return;
    }
    const timeout = setTimeout(() => reject(new Error('Google Maps timeout')), 8000);
    window.gm_authFailure = () => {
      clearTimeout(timeout);
      initLeafletOrCanvas();
      renderMapOverlays();
      if (state.livePosition) updateLiveMapMarker(state.livePosition);
    };
    window.__onGoogleMapsReady = () => {
      clearTimeout(timeout);
      resolve();
    };
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&callback=__onGoogleMapsReady`;
    script.async = true;
    script.defer = true;
    script.onerror = () => {
      clearTimeout(timeout);
      reject(new Error('Google Maps SDK failed'));
    };
    document.head.appendChild(script);
  });
}

function initGoogleMap() {
  clearPreviousMapInstance();
  el('map').classList.remove('hidden');
  el('fallbackMapCanvas').classList.add('hidden');
  el('googleMapTypeSelect').classList.remove('hidden');
  el('leafletLayerSelect').classList.add('hidden');

  state.mapMode = 'google';
  state.map = new google.maps.Map(el('map'), {
    center: { lat: 17.4259, lng: 78.3264 },
    zoom: 16,
    mapTypeId: el('googleMapTypeSelect').value || 'roadmap',
    styles: state.theme === 'dark' ? GOOGLE_DARK_STYLE : null,
    streetViewControl: true,
    fullscreenControl: false,
    mapTypeControl: false,
  });
}

function initLeafletOrCanvas() {
  clearPreviousMapInstance();
  el('googleMapTypeSelect').classList.add('hidden');

  if (!state.hasLeaflet) {
    state.mapMode = 'canvas';
    el('leafletLayerSelect').classList.add('hidden');
    el('map').classList.add('hidden');
    el('fallbackMapCanvas').classList.remove('hidden');
    return;
  }

  state.mapMode = 'leaflet';
  el('map').classList.remove('hidden');
  el('fallbackMapCanvas').classList.add('hidden');
  el('leafletLayerSelect').classList.remove('hidden');

  const provider = getSelectedTileProvider();

  state.map = L.map('map', { zoomControl: true, attributionControl: false, preferCanvas: true }).setView([17.4259, 78.3264], 16);
  state.tileLayer = L.tileLayer(provider.url, {
    maxZoom: 20,
    subdomains: provider.subdomains,
    attribution: provider.attribution,
    keepBuffer: 4,
    updateWhenIdle: false,
  }).addTo(state.map);

  state.routeLayerGroup = L.layerGroup().addTo(state.map);
  state.map.on('click', () => {
    if (state.selectedPointId || state.selectedPinId) {
      clearAllSelections();
    }
  });
}

async function initMap() {
  try {
    const resp = await fetch('/api/config');
    if (resp.ok) state.config = await resp.json();
  } catch {
    // Use defaults
  }

  if (state.config.useGoogleJsSdk && state.config.googleMapsApiKey) {
    try {
      await loadGoogleMapsScript(state.config.googleMapsApiKey);
      initGoogleMap();
      return;
    } catch {
      // Fall through to keyless Google Maps / Leaflet
    }
  }

  initLeafletOrCanvas();
}

function mapSetView(lat, lng, zoom = 17) {
  if (state.mapMode === 'google' && state.map) {
    state.map.panTo({ lat, lng });
    state.map.setZoom(zoom);
  } else if (state.mapMode === 'leaflet' && state.map) {
    state.map.setView([lat, lng], zoom, { animate: true });
  }
}

function mapFitBounds(latLngPairs) {
  if (!latLngPairs || latLngPairs.length === 0) return;
  if (latLngPairs.length === 1) {
    mapSetView(latLngPairs[0][0], latLngPairs[0][1], 17);
    return;
  }
  if (state.mapMode === 'google' && state.map) {
    const bounds = new google.maps.LatLngBounds();
    latLngPairs.forEach(([lat, lng]) => bounds.extend({ lat, lng }));
    state.map.fitBounds(bounds, 50);
  } else if (state.mapMode === 'leaflet' && state.map) {
    state.map.fitBounds(latLngPairs, { padding: [50, 50], maxZoom: 18 });
  }
}

function updateLiveMapMarker(pos) {
  if (!pos) return;

  if (!state.hasCenteredInitially) {
    state.hasCenteredInitially = true;
    mapSetView(pos.lat, pos.lng, 17);
  }

  if (state.mapMode === 'google' && state.map) {
    const position = { lat: pos.lat, lng: pos.lng };
    if (!state.liveMarker) {
      state.liveMarker = new google.maps.Marker({
        position,
        map: state.map,
        zIndex: 1000,
        title: `Live: ${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)}`,
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          scale: 9,
          fillColor: '#3b82f6',
          fillOpacity: 1,
          strokeColor: '#ffffff',
          strokeWeight: 3,
        },
      });
      state.liveMarker.addListener('click', () => {
        const cur = state.livePosition || pos;
        window.open(googleMapsUrl(cur.lat, cur.lng), '_blank', 'noopener');
      });
    } else {
      state.liveMarker.setPosition(position);
    }

    if (pos.accuracy !== null) {
      if (!state.liveAccuracyCircle) {
        state.liveAccuracyCircle = new google.maps.Circle({
          map: state.map,
          center: position,
          radius: pos.accuracy,
          strokeColor: '#3b82f6',
          strokeOpacity: 0.7,
          strokeWeight: 1,
          fillColor: '#3b82f6',
          fillOpacity: 0.14,
        });
      } else {
        state.liveAccuracyCircle.setCenter(position);
        state.liveAccuracyCircle.setRadius(pos.accuracy);
      }
    }
    return;
  }

  if (state.mapMode === 'leaflet' && state.map) {
    const latlng = [pos.lat, pos.lng];
    if (!state.liveMarker) {
      const icon = L.divIcon({
        className: '',
        html: '<div class="live-gps-marker"></div>',
        iconSize: [18, 18],
        iconAnchor: [9, 9],
      });
      state.liveMarker = L.marker(latlng, { icon, zIndexOffset: 1000 }).addTo(state.map);
      state.liveMarker.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        const cur = state.livePosition || pos;
        window.open(googleMapsUrl(cur.lat, cur.lng), '_blank', 'noopener');
      });
    } else {
      state.liveMarker.setLatLng(latlng);
    }
    state.liveMarker.bindTooltip(
      `Live: ${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)} (Click to open Google Maps)`,
      { direction: 'top' }
    );

    if (pos.accuracy !== null) {
      if (!state.liveAccuracyCircle) {
        state.liveAccuracyCircle = L.circle(latlng, {
          radius: pos.accuracy,
          color: '#3b82f6',
          fillColor: '#3b82f6',
          fillOpacity: 0.14,
          weight: 1,
          interactive: false,
        }).addTo(state.map);
      } else {
        state.liveAccuracyCircle.setLatLng(latlng).setRadius(pos.accuracy);
      }
    }
    return;
  }

  renderFallbackCanvas();
}

function renderMapOverlays() {
  const pathPoints = state.chronologicalPoints;

  if (state.mapMode === 'google' && state.map) {
    state.googleOverlays.forEach((o) => o.setMap(null));
    state.googleOverlays = [];
    if (state.selectedMarker) {
      state.selectedMarker.setMap(null);
      state.selectedMarker = null;
    }

    if (pathPoints.length > 1) {
      const line = new google.maps.Polyline({
        path: pathPoints.map((p) => ({ lat: p.lat, lng: p.lng })),
        map: state.map,
        strokeColor: '#3b82f6',
        strokeWeight: 4,
        strokeOpacity: 0.85,
      });
      state.googleOverlays.push(line);
    }

    for (const pin of state.pins) {
      const iconEmoji = CATEGORY_ICONS[pin.category] || '📍';
      const isSelectedPin = state.selectedPinId === pin.id;
      const marker = new google.maps.Marker({
        position: { lat: pin.lat, lng: pin.lng },
        map: state.map,
        title: `${pin.name} (${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)})`,
        label: { text: iconEmoji, fontSize: isSelectedPin ? '18px' : '15px' },
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          scale: isSelectedPin ? 18 : 15,
          fillColor: isSelectedPin ? '#059669' : '#10b981',
          fillOpacity: 1,
          strokeColor: isSelectedPin ? '#fef08a' : '#ffffff',
          strokeWeight: isSelectedPin ? 3 : 2,
        },
        zIndex: isSelectedPin ? 1150 : 900,
      });
      marker.addListener('click', () => {
        window.open(googleMapsUrl(pin.lat, pin.lng), '_blank', 'noopener');
      });
      state.googleOverlays.push(marker);
      if (isSelectedPin && state.keepSelectedPopupOpen) {
        state.autoPanPopupOnce = false;
        const info = new google.maps.InfoWindow({
          content: `<div class="geo-popup-card"><span class="geo-popup-title"><span class="pin-3d-badge is-emerald" aria-hidden="true"></span>${escapeHtml(pin.name)}</span><br/>${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}${pin.address ? `<br/><span>${escapeHtml(pin.address)}</span>` : ''}<br/><a href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a></div>`,
        });
        info.addListener('closeclick', () => {
          if (!state.isRebuildingOverlays) state.keepSelectedPopupOpen = false;
        });
        info.open(state.map, marker);
        state.googleOverlays.push(info);
      }
    }

    if (state.selectedPointId) {
      const pt = state.points.find((p) => p.id === state.selectedPointId);
      if (pt) {
        state.selectedMarker = new google.maps.Marker({
          position: { lat: pt.lat, lng: pt.lng },
          map: state.map,
          zIndex: 1250,
          icon: {
            path: 'M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5S10.62 6.5 12 6.5s2.5 1.12 2.5 2.5S13.38 11.5 12 11.5z',
            fillColor: '#f97316',
            fillOpacity: 1,
            strokeColor: '#ffffff',
            strokeWeight: 2,
            scale: 1.75,
            anchor: new google.maps.Point(12, 22),
          },
        });
        if (state.keepSelectedPopupOpen) {
          state.autoPanPopupOnce = false;
          const info = new google.maps.InfoWindow({
            content: `<div style="color:#0f172a;font-size:12px;"><span class="geo-popup-title"><span class="pin-3d-badge" aria-hidden="true"></span>Selected Fix • ${formatTime(pt.timestamp)}</span><br/>${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}${pt.address ? `<br/>${escapeHtml(pt.address)}` : ''}<br/><a href="${googleMapsUrl(pt.lat, pt.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a></div>`,
          });
          info.addListener('closeclick', () => {
            if (!state.isRebuildingOverlays) state.keepSelectedPopupOpen = false;
          });
          info.open(state.map, state.selectedMarker);
          state.googleOverlays.push(info);
        }
      }
    }
    return;
  }

  if (state.mapMode === 'leaflet' && state.map) {
    state.isRebuildingOverlays = true;
    try {
      state.routeLayerGroup.clearLayers();
      if (state.selectedMarker) {
        state.map.removeLayer(state.selectedMarker);
        state.selectedMarker = null;
      }

      // Tracked route polyline (read-only visual of real lat/lng points)
      if (pathPoints.length > 1) {
        L.polyline(
          pathPoints.map((p) => [p.lat, p.lng]),
          { color: '#2563eb', weight: 4, opacity: 0.85, interactive: false }
        ).addTo(state.routeLayerGroup);
      }

      // Subtle breadcrumb dots for tracked coordinate changes (downsampled for large tracks, selected always shown)
      const dotStride = pathPoints.length > 220 ? Math.ceil(pathPoints.length / 220) : 1;
      let selectedDotRef = null;
      for (let i = 0; i < pathPoints.length; i += 1) {
        const pt = pathPoints[i];
        const isSelected = state.selectedPointId === pt.id;
        if (dotStride > 1 && !isSelected && i !== 0 && i !== pathPoints.length - 1 && i % dotStride !== 0) {
          continue;
        }
        const dot = L.circleMarker([pt.lat, pt.lng], {
          radius: isSelected ? 7 : 4,
          color: isSelected ? '#ffffff' : '#1d4ed8',
          fillColor: isSelected ? '#f59e0b' : '#60a5fa',
          fillOpacity: 0.95,
          weight: isSelected ? 2.5 : 1.5,
        }).addTo(state.routeLayerGroup);

        dot.bindTooltip(
          `${formatTime(pt.timestamp)} • ${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}`,
          { direction: 'top' }
        );
        dot.on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          if (state.selectedPointId === pt.id) clearAllSelections();
          else selectTimelinePoint(pt.id);
        });
        if (isSelected) selectedDotRef = dot;
      }
      if (selectedDotRef) selectedDotRef.bringToFront();

      // 3D Animated Pointed Marker Pin pointing right onto the highlighted coordinate dot
      if (state.selectedPointId) {
        const pt = state.points.find((p) => p.id === state.selectedPointId);
        if (pt) {
          const pinIcon = L.divIcon({
            className: '',
            html: '<div class="selected-spot-pin"><span class="selected-spot-pulse"></span><span class="selected-spot-pulse ring-2"></span><span class="selected-spot-dot"></span><span class="selected-spot-marker-3d"><span class="selected-spot-teardrop-3d"><span class="selected-spot-3d-core"></span></span></span></div>',
            iconSize: [44, 54],
            iconAnchor: [22, 46],
            popupAnchor: [0, -48],
          });
          state.selectedMarker = L.marker([pt.lat, pt.lng], {
            icon: pinIcon,
            zIndexOffset: 1250,
          }).addTo(state.map);

          state.selectedMarker.bindPopup(
            `<div class="geo-popup-card">
              <span class="geo-popup-title"><span class="pin-3d-badge" aria-hidden="true"></span>Selected Fix • ${formatTime(pt.timestamp)}</span><br/>
              <code>${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}</code>
              ${pt.address ? `<br/><span>${escapeHtml(pt.address)}</span>` : ''}
              <br/><a href="${googleMapsUrl(pt.lat, pt.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a>
            </div>`,
            { autoClose: false, closeOnClick: false, autoPan: false }
          );
          state.selectedMarker.on('popupclose', () => {
            if (!state.isRebuildingOverlays && state.selectedPointId === pt.id) {
              clearAllSelections();
            }
          });
          state.selectedMarker.on('click', (e) => {
            L.DomEvent.stopPropagation(e);
            clearAllSelections();
          });
          if (state.keepSelectedPopupOpen) {
            state.autoPanPopupOnce = false;
            state.selectedMarker.openPopup();
          }
        }
      }

      // Named Pinned Locations — 3D animated emerald pointed pin; click toggles popup & highlight
      for (const pin of state.pins) {
        const isSelectedPin = state.selectedPinId === pin.id;
        const markerIcon = L.divIcon({
          className: '',
          html: `<div class="selected-spot-pin is-emerald ${isSelectedPin ? 'is-highlighted' : ''}"><span class="selected-spot-pulse"></span><span class="selected-spot-pulse ring-2"></span><span class="selected-spot-dot"></span><span class="selected-spot-marker-3d"><span class="selected-spot-teardrop-3d"><span class="selected-spot-3d-core"></span></span></span></div>`,
          iconSize: [44, 54],
          iconAnchor: [22, 46],
          popupAnchor: [0, -48],
        });
        const marker = L.marker([pin.lat, pin.lng], {
          icon: markerIcon,
          zIndexOffset: isSelectedPin ? 1250 : 900,
        }).addTo(state.routeLayerGroup);

        marker.bindTooltip(
          `${escapeHtml(pin.name)} (${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)})${pin.address ? ` • ${escapeHtml(pin.address)}` : ''}`,
          { direction: 'top' }
        );
        marker.bindPopup(
          `<div class="geo-popup-card">
            <span class="geo-popup-title"><span class="pin-3d-badge is-emerald" aria-hidden="true"></span>${escapeHtml(pin.name)}</span><br/>
            <code>${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}</code>
            ${pin.address ? `<br/><span>${escapeHtml(pin.address)}</span>` : ''}
            <br/><a href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a>
          </div>`,
          { autoClose: false, closeOnClick: false, autoPan: false }
        );
        marker.on('popupclose', () => {
          if (!state.isRebuildingOverlays && state.selectedPinId === pin.id) {
            clearAllSelections();
          }
        });
        marker.on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          if (state.selectedPinId === pin.id) {
            clearAllSelections();
            return;
          }
          selectPinnedLocation(pin.id);
        });
        if (isSelectedPin && state.keepSelectedPopupOpen) {
          state.autoPanPopupOnce = false;
          marker.openPopup();
        }
      }
    } finally {
      state.isRebuildingOverlays = false;
    }
    return;
  }

  renderFallbackCanvas();
}

function renderFallbackCanvas() {
  const canvas = el('fallbackMapCanvas');
  if (!canvas || canvas.classList.contains('hidden')) return;
  const rect = canvas.parentElement.getBoundingClientRect();
  canvas.width = rect.width || 800;
  canvas.height = rect.height || 600;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = state.theme === 'dark' ? '#0f172a' : '#e2e8f0';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const pts = [...state.chronologicalPoints];
  if (state.livePosition) pts.push(state.livePosition);
  if (pts.length === 0) return;

  let minLat = Math.min(...pts.map((p) => p.lat));
  let maxLat = Math.max(...pts.map((p) => p.lat));
  let minLng = Math.min(...pts.map((p) => p.lng));
  let maxLng = Math.max(...pts.map((p) => p.lng));
  const pad = 0.002;
  if (maxLat - minLat < pad) { minLat -= pad / 2; maxLat += pad / 2; }
  if (maxLng - minLng < pad) { minLng -= pad / 2; maxLng += pad / 2; }

  const toXY = (lat, lng) => ({
    x: 60 + ((lng - minLng) / (maxLng - minLng)) * (canvas.width - 120),
    y: canvas.height - 60 - ((lat - minLat) / (maxLat - minLat)) * (canvas.height - 120),
  });

  if (state.chronologicalPoints.length > 1) {
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 3;
    ctx.beginPath();
    state.chronologicalPoints.forEach((p, idx) => {
      const { x, y } = toXY(p.lat, p.lng);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  if (state.livePosition) {
    const { x, y } = toXY(state.livePosition.lat, state.livePosition.lng);
    ctx.fillStyle = '#3b82f6';
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ---------------- Live HUD, Elevation & Auto Tracking ----------------

function shouldAdoptLiveFix(candidate) {
  if (!candidate) return false;
  if (!state.livePosition) return true;
  const curAcc = state.livePosition.accuracy;
  const newAcc = candidate.accuracy;
  const curTs = Date.parse(state.livePosition.timestamp || 0);
  const newTs = Date.parse(candidate.timestamp || 0);
  if (Number.isFinite(curTs) && Number.isFinite(newTs) && newTs < curTs - 1000) {
    return false;
  }
  const ageDiffMs = newTs - curTs;

  // If current fix is very recent (<15s) and strictly more accurate, keep it over a coarser reading
  if (
    ageDiffMs < 15000 &&
    curAcc !== null &&
    curAcc !== undefined &&
    newAcc !== null &&
    newAcc !== undefined &&
    newAcc > curAcc * 1.15
  ) {
    return false;
  }
  return true;
}

async function updateLiveHud(pos, statusLabel = 'Live Auto-Track', forceAdopt = false) {
  if (!pos) return;
  if (!forceAdopt && !shouldAdoptLiveFix(pos)) return;
  state.livePosition = { ...pos };

  const latStr = Number(pos.lat).toFixed(6);
  const lngStr = Number(pos.lng).toFixed(6);
  el('gpsStatusText').textContent = state.trackingActive ? statusLabel : 'Last Location';
  el('hudLat').textContent = latStr;
  el('hudLng').textContent = lngStr;
  el('hudAcc').textContent =
    pos.accuracy !== null && pos.accuracy !== undefined ? `±${Math.round(pos.accuracy)} m` : '—';

  el('lastFixTime').textContent = `Fix @ ${formatTime(pos.timestamp || new Date().toISOString())}`;
  el('detailDms').textContent = formatDMS(pos.lat, pos.lng);
  el('detailSpeed').textContent =
    pos.speed !== null && pos.speed !== undefined
      ? `${(pos.speed * 3.6).toFixed(1)} km/h`
      : '0.0 km/h';

  const mapUrl = googleMapsUrl(pos.lat, pos.lng);
  const mapsBtn = el('btnLiveLatLngMaps');
  mapsBtn.href = mapUrl;
  mapsBtn.classList.remove('disabled');
  el('liveLatLngBtnText').textContent = `${latStr}, ${lngStr}`;

  const gpsBadge = el('gpsStatusBadge');
  if (gpsBadge) gpsBadge.href = mapUrl;

  updateLiveMapMarker(state.livePosition);

  // Instant HUD values first; enrich elevation & street address in background without blocking GPS saves
  if (pos.altitude !== null && pos.altitude !== undefined && Number(pos.altitude) > 0) {
    el('detailAlt').textContent = `${Number(pos.altitude).toFixed(1)} m`;
  } else {
    lookupElevation(pos.lat, pos.lng).then((elev) => {
      if (elev !== null) {
        if (state.livePosition) state.livePosition.altitude = elev;
        if (el('detailAlt')) el('detailAlt').textContent = `${elev.toFixed(1)} m`;
      } else if (pos.altitude !== null && pos.altitude !== undefined) {
        if (el('detailAlt')) el('detailAlt').textContent = `${Number(pos.altitude).toFixed(1)} m`;
      } else if (el('detailAlt')) {
        el('detailAlt').textContent = 'Unavailable';
      }
    }).catch(() => { });
  }

  if (pos.address) {
    el('detailAddress').textContent = pos.address;
    rememberSplashCityContext(pos.lat, pos.lng, pos.address);
  } else {
    reverseGeocode(pos.lat, pos.lng).then((addr) => {
      if (addr) {
        if (state.livePosition) state.livePosition.address = addr;
        if (el('detailAddress')) el('detailAddress').textContent = addr;
        rememberSplashCityContext(pos.lat, pos.lng, addr);
      } else {
        rememberSplashCityContext(pos.lat, pos.lng, '');
      }
    }).catch(() => {
      rememberSplashCityContext(pos.lat, pos.lng, '');
    });
  }
}

async function persistPoint(pointPayload) {
  const intervalSec = Math.max(1, Math.min(3600, Math.round(Number(state.trackerSettings?.trackIntervalSec || 5))));
  const payload = {
    ...pointPayload,
    intervalSec: pointPayload.intervalSec || intervalSec,
    exactTick: Boolean(pointPayload.exactTick),
    userId: state.profile?.id || pointPayload.userId || '',
    userName: state.profile?.name || pointPayload.userName || '',
  };
  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch('/api/points', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      signal: controller.signal,
      body: JSON.stringify(payload),
    });
    clearTimeout(timeoutTimer);
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Failed to save coordinate');
    if (data.paused === true) {
      state.trackingActive = false;
      try {
        localStorage.setItem(getTrackingStorageKey(), 'false');
      } catch {
        // Ignore storage error
      }
      stopSilentBrowserGps();
      applyTrackingStatusUI();
      return null;
    }
    return data.point;
  } catch (err) {
    clearTimeout(timeoutTimer);
    const offlineRecord = {
      ...payload,
      id: payload.id || `pt_offline_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: payload.timestamp || new Date().toISOString(),
    };
    await queuePendingPoint(offlineRecord);
    if (state.profile?.id) {
      const uid = state.profile.id;
      const cached = getUserCacheJson('geotimeline_cache_points', uid, []);
      setUserCacheJson('geotimeline_cache_points', uid, [offlineRecord, ...cached].slice(0, 350));
      state.points = [offlineRecord, ...state.points];
      state.chronologicalPoints = [...state.points].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
      renderSummary();
      renderTimelineFeed();
      renderMapOverlays();
    }
    return offlineRecord;
  }
}

function buildGeoPosFromCoords(position) {
  const c = position.coords;
  return {
    lat: Number(c.latitude.toFixed(7)),
    lng: Number(c.longitude.toFixed(7)),
    accuracy: Number.isFinite(c.accuracy) ? Number(c.accuracy.toFixed(1)) : null,
    altitude: Number.isFinite(c.altitude) ? Number(c.altitude.toFixed(1)) : null,
    speed: Number.isFinite(c.speed) ? Number(c.speed.toFixed(2)) : null,
    heading: Number.isFinite(c.heading) ? Number(c.heading.toFixed(1)) : null,
    timestamp: new Date(position.timestamp || Date.now()).toISOString(),
  };
}

function isNativeAndroidApp() {
  try {
    return Boolean(window.GeoTimelineNative?.isNativeApp?.());
  } catch {
    return false;
  }
}

function hasNativeLocationPerm() {
  try {
    return Boolean(window.GeoTimelineNative?.hasLocationPermission?.());
  } catch {
    return false;
  }
}

function isNativeDeviceGpsOn() {
  try {
    if (typeof window.GeoTimelineNative?.isLocationEnabled === 'function') {
      return Boolean(window.GeoTimelineNative.isLocationEnabled());
    }
    return true;
  } catch {
    return true;
  }
}

function showLocationPermissionGate(mode = 'prompt', detail = '') {
  dismissLaunchSplash();
  const gate = el('locationPermissionGate');
  const titleEl = el('locationGateTitle');
  const descEl = el('locationGateDesc');
  const blockedEl = el('locationGateBlockedHelp');
  const btn = el('btnAllowLocationGate');
  if (!gate) return;

  if (mode === 'gps_off') {
    if (titleEl) titleEl.textContent = 'Turn On Location to Continue';
    if (descEl) {
      descEl.textContent =
        detail || 'Your phone Location / GPS is currently turned off. Turn on Location to continue using GeoTimeline.';
    }
    blockedEl?.classList.remove('hidden');
    if (btn) btn.querySelector('span').textContent = isNativeAndroidApp() ? 'Turn On Location' : 'Retry Location Access';
  } else if (mode === 'denied') {
    if (titleEl) titleEl.textContent = 'Location Permission Blocked';
    if (descEl) {
      descEl.textContent =
        detail || 'Location access is currently blocked or turned off. Enable GPS permission to continue using GeoTimeline.';
    }
    blockedEl?.classList.remove('hidden');
    if (btn) btn.querySelector('span').textContent = 'Retry Location Access';
  } else {
    if (titleEl) titleEl.textContent = 'Allow Location to Continue';
    if (descEl) {
      descEl.textContent =
        detail || 'GeoTimeline needs your live device GPS location to track your exact coordinates, street area, and real-time map route.';
    }
    blockedEl?.classList.add('hidden');
    if (btn) btn.querySelector('span').textContent = 'Allow Location Access';
  }
  gate.classList.remove('hidden');
}

function hideLocationPermissionGate() {
  el('locationPermissionGate')?.classList.add('hidden');
}

function checkNativeLocationStateAndGate() {
  if (!isNativeAndroidApp()) return true;
  if (!hasNativeLocationPerm()) {
    state.locationPermissionState = 'denied';
    state.latestSensorPos = null;
    stopSilentBrowserGps();
    showLocationPermissionGate(
      'denied',
      'Location permission is required. Allow Location permission to continue using GeoTimeline.'
    );
    applyTrackingStatusUI();
    return false;
  }
  if (!isNativeDeviceGpsOn()) {
    state.locationPermissionState = 'denied';
    state.latestSensorPos = null;
    stopSilentBrowserGps();
    showLocationPermissionGate(
      'gps_off',
      'Your phone Location / GPS is turned off. Turn on Location to continue using GeoTimeline.'
    );
    applyTrackingStatusUI();
    return false;
  }
  return true;
}

async function recordPosPoint(pos, { exactTick = true } = {}) {
  if (!pos || !state.trackingActive) return;
  const intervalSec = Math.max(1, Math.min(3600, Math.round(Number(state.trackerSettings?.trackIntervalSec || 5))));
  const stamped = {
    ...pos,
    timestamp: exactTick ? new Date().toISOString() : pos.timestamp || new Date().toISOString(),
    intervalSec,
    exactTick,
  };
  if (state.livePosition?.altitude && (!stamped.altitude || Number(stamped.altitude) <= 0)) {
    stamped.altitude = state.livePosition.altitude;
  }
  if (state.livePosition?.address && !stamped.address) {
    stamped.address = state.livePosition.address;
  }

  state.lastBrowserFix = stamped;
  state.lastFixRecordedAt = Date.now();
  if (typeof window.__refreshSettings3dTelemetry === 'function') {
    window.__refreshSettings3dTelemetry(true);
  }

  const uid = state.profile?.id || '';
  const tempId = `pt_opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const optimisticPt = {
    ...stamped,
    id: tempId,
    source: 'gps',
    userId: uid,
    userName: state.profile?.name || '',
  };
  const matchesSelectedDay =
    state.activeDate === 'all' || getLocalDateStr(optimisticPt.timestamp) === state.activeDate;
  if (matchesSelectedDay) {
    state.points = [optimisticPt, ...(state.points || [])];
    state.chronologicalPoints = [...state.points].sort(
      (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
    );
    if (uid) {
      const cached = getUserCacheJson('geotimeline_cache_points', uid, []);
      setUserCacheJson('geotimeline_cache_points', uid, [optimisticPt, ...cached].slice(0, 350));
    }
    renderSummary();
    renderTimelineFeed();
    renderMapOverlays();
  }

  persistPoint({ ...stamped, source: 'gps' })
    .then((savedPt) => {
      if (savedPt && savedPt.id) {
        const idx = state.points.findIndex((p) => p.id === tempId);
        if (idx >= 0) {
          state.points[idx] = savedPt;
          state.chronologicalPoints = [...state.points].sort(
            (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
          );
          renderTimelineFeed();
        }
      }
      return loadTimeline(true);
    })
    .catch(() => { });
}

async function handleIncomingBrowserFix(pos, { centerMap = false, forceAdopt = false } = {}) {
  state.lastGpsCallbackAt = Date.now();
  state.latestSensorPos = pos;
  state.latestSensorReceivedAt = Date.now();
  state.locationPermissionState = 'granted';
  hideLocationPermissionGate();
  await updateLiveHud(pos, 'Live GPS', forceAdopt);

  if (centerMap && state.map) {
    mapSetView(pos.lat, pos.lng, 18);
  }

  if (!state.trackingActive) return;

  const intervalSec = Math.max(1, Math.min(3600, Math.round(Number(state.trackerSettings?.trackIntervalSec || 5))));
  const intervalMs = intervalSec * 1000;
  const elapsedSinceRecord = Date.now() - (state.lastFixRecordedAt || 0);
  const firstOrForced = forceAdopt || !state.lastFixRecordedAt;
  const significantMove =
    !state.lastBrowserFix ||
    Math.abs(state.lastBrowserFix.lat - pos.lat) >= 0.00001 ||
    Math.abs(state.lastBrowserFix.lng - pos.lng) >= 0.00001;

  if (firstOrForced || (significantMove && elapsedSinceRecord >= intervalMs - 180)) {
    await recordPosPoint(pos, { exactTick: !firstOrForced });
  }
}

function captureImmediateGpsFix({ centerMap = true, forceAdopt = true, enforceGateOnDeny = true } = {}) {
  return new Promise((resolve) => {
    if (!checkNativeLocationStateAndGate()) {
      resolve(null);
      return;
    }
    if (!navigator.geolocation) {
      if (enforceGateOnDeny) {
        showLocationPermissionGate('denied', 'Browser Geolocation is not supported in this browser.');
      }
      resolve(null);
      return;
    }

    const intervalMs = Math.max(1000, Number(state.trackerSettings?.trackIntervalSec || 5) * 1000);
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const pos = buildGeoPosFromCoords(position);
        await handleIncomingBrowserFix(pos, { centerMap, forceAdopt });
        resolve(pos);
      },
      (err) => {
        if (err && err.code === 1 && enforceGateOnDeny) {
          state.locationPermissionState = 'denied';
          state.latestSensorPos = null;
          stopSilentBrowserGps();
          showLocationPermissionGate('denied');
        } else if (err && err.code === 2 && enforceGateOnDeny) {
          if ((isNativeAndroidApp() && !isNativeDeviceGpsOn()) || !state.livePosition) {
            state.locationPermissionState = 'denied';
            state.latestSensorPos = null;
            stopSilentBrowserGps();
            showLocationPermissionGate('gps_off');
          }
        }
        resolve(null);
      },
      { enableHighAccuracy: true, maximumAge: forceAdopt ? 0 : Math.min(1500, Math.floor(intervalMs * 0.4)), timeout: 8000 }
    );
  });
}

async function runExactCadenceStep() {
  if (!checkNativeLocationStateAndGate()) return;
  if (!state.browserGpsActive || !state.trackingActive || state.locationPermissionState !== 'granted') return;
  const intervalSec = Math.max(1, Math.min(3600, Math.round(Number(state.trackerSettings?.trackIntervalSec || 5))));
  const intervalMs = intervalSec * 1000;
  const now = Date.now();
  const sensorAge = now - (state.latestSensorReceivedAt || 0);
  const freshThreshold = Math.min(1800, Math.max(700, Math.round(intervalMs * 0.45)));

  if (state.latestSensorPos && sensorAge <= freshThreshold) {
    await recordPosPoint(state.latestSensorPos, { exactTick: true });
    return;
  }

  let settled = false;
  await new Promise((resolve) => {
    const guardMs = Math.min(2800, Math.max(850, Math.round(intervalMs * 0.7)));
    const guardTimer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      if (state.latestSensorPos && state.trackingActive) {
        await recordPosPoint(state.latestSensorPos, { exactTick: true });
      }
      resolve();
    }, guardMs);

    navigator.geolocation.getCurrentPosition(
      async (position) => {
        if (settled) return;
        settled = true;
        clearTimeout(guardTimer);
        const pos = buildGeoPosFromCoords(position);
        state.latestSensorPos = pos;
        state.latestSensorReceivedAt = Date.now();
        state.lastGpsCallbackAt = Date.now();
        await updateLiveHud(pos, 'Live GPS', false);
        if (state.trackingActive) {
          await recordPosPoint(pos, { exactTick: true });
        }
        resolve();
      },
      async (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(guardTimer);
        if (err && err.code === 1) {
          state.locationPermissionState = 'denied';
          state.latestSensorPos = null;
          stopSilentBrowserGps();
          showLocationPermissionGate('denied');
          applyTrackingStatusUI();
        } else if (err && err.code === 2 && (!isNativeAndroidApp() || !isNativeDeviceGpsOn())) {
          state.locationPermissionState = 'denied';
          state.latestSensorPos = null;
          stopSilentBrowserGps();
          showLocationPermissionGate('gps_off');
          applyTrackingStatusUI();
        } else if (state.latestSensorPos && state.trackingActive) {
          await recordPosPoint(state.latestSensorPos, { exactTick: true });
        }
        resolve();
      },
      { enableHighAccuracy: true, maximumAge: Math.min(1200, Math.floor(intervalMs * 0.35)), timeout: guardMs }
    );
  });
}

function scheduleNextExactTick() {
  if (!state.browserGpsActive || !state.trackingActive) return;
  if (state.gpsPollTimer) {
    clearTimeout(state.gpsPollTimer);
    state.gpsPollTimer = null;
  }
  const intervalSec = Math.max(1, Math.min(3600, Math.round(Number(state.trackerSettings?.trackIntervalSec || 5))));
  const intervalMs = intervalSec * 1000;
  const now = Date.now();
  const baseAt = state.nextTickTargetAt && state.nextTickTargetAt > 0 ? state.nextTickTargetAt : (state.lastFixRecordedAt || now);
  let targetAt = baseAt + intervalMs;
  if (targetAt <= now + 80) {
    targetAt = now + intervalMs;
  }
  state.nextTickTargetAt = targetAt;
  const delayMs = Math.max(150, targetAt - now);

  state.gpsPollTimer = setTimeout(async () => {
    state.gpsPollTimer = null;
    if (!state.browserGpsActive || !state.trackingActive) return;
    await runExactCadenceStep();
    scheduleNextExactTick();
  }, delayMs);
}

function startSilentBrowserGps() {
  if (!checkNativeLocationStateAndGate()) return;
  if (!state.trackingActive || !navigator.geolocation || state.browserGpsActive) return;
  const intervalSec = Math.max(1, Math.min(3600, Math.round(Number(state.trackerSettings?.trackIntervalSec || 5))));
  const pollMs = intervalSec * 1000;
  state.browserGpsActive = true;
  state.nextTickTargetAt = state.lastFixRecordedAt || Date.now();
  state.watchId = navigator.geolocation.watchPosition(
    async (position) => {
      if (!state.trackingActive) return;
      const pos = buildGeoPosFromCoords(position);
      await handleIncomingBrowserFix(pos, {
        centerMap: !state.hasCenteredInitially,
        forceAdopt: false,
      });
    },
    (err) => {
      if (err && err.code === 1) {
        state.locationPermissionState = 'denied';
        state.latestSensorPos = null;
        stopSilentBrowserGps();
        showLocationPermissionGate('denied');
        applyTrackingStatusUI();
      } else if (err && err.code === 2 && (!isNativeAndroidApp() || !isNativeDeviceGpsOn())) {
        state.locationPermissionState = 'denied';
        state.latestSensorPos = null;
        stopSilentBrowserGps();
        showLocationPermissionGate('gps_off');
        applyTrackingStatusUI();
      }
    },
    { enableHighAccuracy: true, maximumAge: Math.min(2000, pollMs), timeout: 15000 }
  );

  // Exact drift-corrected GPS cadence scheduler (records strictly on 1s, 5s, 10s, ..., up to 3600s)
  scheduleNextExactTick();
}

function restartSilentBrowserGps() {
  if (state.trackingActive && state.locationPermissionState === 'granted') {
    stopSilentBrowserGps();
    startSilentBrowserGps();
  }
}

// ---------------- Timeline & Pins Rendering ----------------

function getUserCacheJson(prefix, uid, fallback = []) {
  if (!uid) return fallback;
  try {
    const parsed = JSON.parse(localStorage.getItem(`${prefix}_${uid}`) || 'null');
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function setUserCacheJson(prefix, uid, val) {
  if (!uid) return;
  try {
    localStorage.setItem(`${prefix}_${uid}`, JSON.stringify(val));
  } catch {
    // Ignore storage quota errors
  }
}

function markUserDeletedId(uid, kind, id) {
  if (!uid || !id) return;
  const key = kind === 'pins' ? 'geotimeline_deleted_pins' : 'geotimeline_deleted_points';
  const list = getUserCacheJson(key, uid, []);
  if (!list.includes(id)) {
    list.push(id);
    setUserCacheJson(key, uid, list.slice(-500));
  }
}

function haversineMetersClient(a, b) {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function calcTotalDistanceMeters(chronoPoints) {
  let total = 0;
  for (let i = 1; i < chronoPoints.length; i++) {
    const d = haversineMetersClient(chronoPoints[i - 1], chronoPoints[i]);
    if (d >= 1.5 && d <= 200000) total += d;
  }
  return total;
}

function getLocalDateStr(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function syncMissingToEphemeralContainer(uid, serverPts, serverPins, mergedPts, mergedPins) {
  const now = Date.now();
  if (state._lastContainerHealAt && now - state._lastContainerHealAt < 4000) return;
  const srvPtIds = new Set(serverPts.map((p) => p.id));
  const srvPinIds = new Set(serverPins.map((p) => p.id));
  const missingPts = mergedPts.filter((p) => !srvPtIds.has(p.id)).slice(0, 120);
  const missingPins = mergedPins.filter((p) => !srvPinIds.has(p.id));
  if (missingPts.length === 0 && missingPins.length === 0) return;
  state._lastContainerHealAt = now;
  try {
    if (missingPts.length > 0) {
      await fetch('/api/points/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ points: missingPts }),
      });
    }
    for (const pin of missingPins) {
      await fetch('/api/pins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...pin, userId: uid, userName: state.profile?.name || pin.userName || '' }),
      });
    }
  } catch {
    // Best-effort container catch-up
  }
}

async function loadTimeline(silent = false) {
  const dateParam = state.activeDate || 'all';
  const uid = state.profile?.id || '';
  const userQuery = uid ? `&userId=${encodeURIComponent(uid)}` : '';
  const tzQuery = `&tzOffset=${new Date().getTimezoneOffset()}`;
  const deltaQuery = silent
    ? `&knownCount=${state.points.length}&knownTopId=${encodeURIComponent(state.points[0]?.id || '')}&knownPinCount=${state.pins.length}&knownAddressed=${state.points.filter((p) => Boolean(p.address)).length}`
    : '';
  const resp = await fetch(`/api/timeline?date=${encodeURIComponent(dateParam)}${userQuery}${tzQuery}${deltaQuery}`, {
    cache: 'no-store',
  });
  const data = await resp.json();

  if (data.userLayout) {
    state.layoutDesigner?.applyCloudSnapshot(data.userLayout);
  }

  if (data.user && state.profile && (data.user.name !== state.profile.name || (data.user.contact || '') !== (state.profile.contact || '') || (data.user.avatarColor || '') !== (state.profile.avatarColor || ''))) {
    state.profile = { ...state.profile, ...data.user };
    saveActiveTabProfile(state.profile);
    renderProfileChip();
  }

  if (Number.isFinite(Number(data.trackIntervalSec)) && Number(data.trackIntervalSec) >= 1) {
    const srvSec = Math.min(3600, Math.max(1, Math.round(Number(data.trackIntervalSec))));
    if (state.trackerSettings.trackIntervalSec !== srvSec) {
      state.trackerSettings.trackIntervalSec = srvSec;
      saveTrackerSettings();
      restartSilentBrowserGps();
      restartTrackerPollTimer();
      syncNativeAndroidBridge();
    }
  }

  if (data.settings && typeof data.settings === 'object') {
    let settingsMutated = false;
    if (data.settings.mapLayer && data.settings.mapLayer !== state.trackerSettings.mapLayer) {
      state.trackerSettings.mapLayer = data.settings.mapLayer;
      settingsMutated = true;
      const layerSel = el('leafletLayerSelect');
      if (layerSel && layerSel.value !== data.settings.mapLayer) {
        layerSel.value = data.settings.mapLayer;
        layerSel.dispatchEvent(new Event('change'));
      }
    }
    if (typeof data.settings.toastsEnabled === 'boolean' && data.settings.toastsEnabled !== state.trackerSettings.toastsEnabled) {
      state.trackerSettings.toastsEnabled = data.settings.toastsEnabled;
      settingsMutated = true;
    }
    if (data.settings.theme && ['dark', 'light'].includes(data.settings.theme) && data.settings.theme !== state.theme) {
      state.theme = data.settings.theme === 'dark' ? 'light' : 'dark';
      toggleTheme();
    }
    if (settingsMutated) saveTrackerSettings();
  }

  if (uid && data.persistent === true && typeof data.trackingActive === 'boolean') {
    const serverActive = data.trackingActive;
    try {
      localStorage.setItem(getTrackingStorageKey(uid), String(serverActive));
    } catch {
      // Ignore storage error
    }
    if (state.trackingActive !== serverActive) {
      state.trackingActive = serverActive;
      if (!serverActive) stopSilentBrowserGps();
      else await tryAutoStartBrowserGps();
      applyTrackingStatusUI();
    }
  }

  if (uid && data.userExists === false) {
    if (data.deleted === true || data.persistent === true) {
      handleDeletedUserRedirect();
      return;
    }
    await rehydrateUserToContainer();
  }

  if (data.unchanged === true) return;

  let nextPoints = data.points || [];
  let nextPins = data.pins || [];
  let nextSummary = data.summary || null;

  if (uid && data.persistent === false) {
    const delPts = new Set(getUserCacheJson('geotimeline_deleted_points', uid, []));
    const delPins = new Set(getUserCacheJson('geotimeline_deleted_pins', uid, []));
    const clearedBefore = Number(localStorage.getItem(`geotimeline_cleared_before_${uid}`) || 0);

    const isPointKept = (p) => {
      if (!p || !p.id || delPts.has(p.id)) return false;
      if (clearedBefore && Date.parse(p.timestamp) <= clearedBefore) return false;
      if (dateParam !== 'all' && getLocalDateStr(p.timestamp) !== dateParam) return false;
      return true;
    };
    const isPinKept = (p) => p && p.id && !delPins.has(p.id);

    const serverPtsFiltered = nextPoints.filter(isPointKept);
    const serverPinsFiltered = nextPins.filter(isPinKept);
    const cachedAllPts = getUserCacheJson('geotimeline_cache_points', uid, []);
    const cachedAllPins = getUserCacheJson('geotimeline_cache_pins', uid, []);

    const ptById = new Map();
    for (const p of cachedAllPts) if (isPointKept(p)) ptById.set(p.id, p);
    for (const p of serverPtsFiltered) ptById.set(p.id, p);
    nextPoints = [...ptById.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

    const pinById = new Map();
    for (const p of cachedAllPins) if (isPinKept(p)) pinById.set(p.id, p);
    for (const p of serverPinsFiltered) pinById.set(p.id, p);
    nextPins = [...pinById.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

    // Persist union of all known non-deleted cached points across dates
    const allCacheMap = new Map();
    for (const p of cachedAllPts) {
      if (p?.id && !delPts.has(p.id) && (!clearedBefore || Date.parse(p.timestamp) > clearedBefore)) {
        allCacheMap.set(p.id, p);
      }
    }
    for (const p of serverPtsFiltered) allCacheMap.set(p.id, p);
    setUserCacheJson(
      'geotimeline_cache_points',
      uid,
      [...allCacheMap.values()]
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
        .slice(0, 350)
    );
    setUserCacheJson('geotimeline_cache_pins', uid, nextPins);

    if (nextPoints.length > serverPtsFiltered.length || nextPins.length > serverPinsFiltered.length) {
      syncMissingToEphemeralContainer(uid, serverPtsFiltered, serverPinsFiltered, nextPoints, nextPins);
      const chronoMerged = [...nextPoints].sort(
        (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
      );
      nextSummary = {
        ...(nextSummary || {}),
        totalDistanceMeters: Math.max(
          nextSummary?.totalDistanceMeters || 0,
          calcTotalDistanceMeters(chronoMerged)
        ),
        latestPoint: nextPoints[0] || nextSummary?.latestPoint || null,
      };
    }
  } else if (uid) {
    if (nextPoints.length > 0) setUserCacheJson('geotimeline_cache_points', uid, nextPoints.slice(0, 250));
    setUserCacheJson('geotimeline_cache_pins', uid, nextPins);
  }

  const prevCount = state.points.length;
  const prevTopId = state.points[0]?.id || null;
  const prevPinCount = state.pins.length;
  const prevAddressed = state.points.filter((p) => Boolean(p.address)).length;
  const nextAddressed = nextPoints.filter((p) => Boolean(p.address)).length;

  if (
    silent &&
    prevCount === nextPoints.length &&
    prevTopId === (nextPoints[0]?.id || null) &&
    prevPinCount === nextPins.length &&
    prevAddressed === nextAddressed
  ) {
    return;
  }

  state.points = nextPoints;
  state.chronologicalPoints = [...nextPoints].sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
  );
  state.pins = nextPins;
  state.summary = nextSummary;

  if (state.summary?.latestPoint) {
    await updateLiveHud(
      state.summary.latestPoint,
      state.browserGpsActive ? 'Live GPS' : 'Live Auto-Track'
    );
  }

  renderSummary();
  renderPinsList();
  renderTimelineFeed();
  renderMapOverlays();
  if (state.fullViewMode) renderFullViewContent();
}

function renderSummary() {
  el('statPoints').textContent = String(state.points.length);
  el('statPins').textContent = String(state.pins.length);
  el('statDistance').textContent = formatDistance(state.summary?.totalDistanceMeters || 0);
  el('dayBadge').textContent = state.activeDate === 'all' ? 'All Days' : state.activeDate;
}

async function deletePin(pinId) {
  const pin = state.pins.find((p) => p.id === pinId);
  const confirmed = await showConfirmPop(
    `Remove pinned location "${pin?.name || 'Pin'}"?`
  );
  if (!confirmed) return;
  const uid = state.profile?.id || '';
  markUserDeletedId(uid, 'pins', pinId);
  if (uid) {
    const cachedPins = getUserCacheJson('geotimeline_cache_pins', uid, []).filter((p) => p.id !== pinId);
    setUserCacheJson('geotimeline_cache_pins', uid, cachedPins);
  }
  const resp = await fetch(`/api/pins/${encodeURIComponent(pinId)}`, { method: 'DELETE' });
  if (resp.ok || resp.status === 404) {
    if (state.selectedPinId === pinId) clearAllSelections();
    await loadTimeline(false);
    showToast('Pinned location removed');
  }
}

async function deleteTimelinePoint(pointId) {
  const pt = state.points.find((p) => p.id === pointId);
  const coordText = pt ? `${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}` : 'this coordinate';
  const confirmed = await showConfirmPop(`Remove ${coordText} from Coordinate Timeline?`);
  if (!confirmed) return;
  const uid = state.profile?.id || '';
  markUserDeletedId(uid, 'points', pointId);
  if (uid) {
    const cachedPts = getUserCacheJson('geotimeline_cache_points', uid, []).filter((p) => p.id !== pointId);
    setUserCacheJson('geotimeline_cache_points', uid, cachedPts);
  }
  const resp = await fetch(`/api/points/${encodeURIComponent(pointId)}`, { method: 'DELETE' });
  if (resp.ok || resp.status === 404) {
    if (state.selectedPointId === pointId) clearAllSelections();
    await loadTimeline(false);
    showToast('Coordinate removed from timeline');
  }
}

async function clearTimelineDay() {
  const label = state.activeDate === 'all' ? 'ALL recorded timeline points' : `all timeline points for ${state.activeDate}`;
  const confirmed = await showConfirmPop(`Delete ${label}? (Your Pinned Locations will be kept.)`);
  if (!confirmed) return;
  const uid = state.profile?.id || '';
  if (uid) {
    const cachedPts = getUserCacheJson('geotimeline_cache_points', uid, []);
    const remaining = state.activeDate === 'all'
      ? []
      : cachedPts.filter((p) => getLocalDateStr(p.timestamp) !== state.activeDate);
    setUserCacheJson('geotimeline_cache_points', uid, remaining);
    if (state.activeDate === 'all') {
      try {
        localStorage.setItem(`geotimeline_cleared_before_${uid}`, String(Date.now()));
      } catch {
        // Ignore storage error
      }
    }
    for (const p of state.points) markUserDeletedId(uid, 'points', p.id);
  }
  const userQuery = uid ? `&userId=${encodeURIComponent(uid)}` : '';
  const tzQuery = `&tzOffset=${new Date().getTimezoneOffset()}`;
  const query = `${state.activeDate === 'all' ? 'all=true' : `date=${encodeURIComponent(state.activeDate)}`}${userQuery}${tzQuery}`;
  const resp = await fetch(`/api/points?${query}`, { method: 'DELETE' });
  if (resp.ok) {
    state.selectedPointId = null;
    await loadTimeline(false);
    showToast('Timeline cleared');
  }
}

function refineAccuracyNow() {
  if (!navigator.geolocation) {
    showToast('Browser Geolocation unavailable — using Windows High-Accuracy service');
    return;
  }
  el('gpsStatusText').textContent = 'Refining GPS…';
  navigator.geolocation.getCurrentPosition(
    async (position) => {
      const c = position.coords;
      const pos = {
        lat: Number(c.latitude.toFixed(7)),
        lng: Number(c.longitude.toFixed(7)),
        accuracy: Number.isFinite(c.accuracy) ? Number(c.accuracy.toFixed(1)) : null,
        altitude: Number.isFinite(c.altitude) ? Number(c.altitude.toFixed(1)) : null,
        speed: Number.isFinite(c.speed) ? Number(c.speed.toFixed(2)) : null,
        heading: Number.isFinite(c.heading) ? Number(c.heading.toFixed(1)) : null,
        timestamp: new Date(position.timestamp || Date.now()).toISOString(),
      };
      await updateLiveHud(pos, 'High-Accuracy GPS', true);
      mapSetView(pos.lat, pos.lng, 18);
      if (state.livePosition?.altitude) pos.altitude = state.livePosition.altitude;
      if (state.livePosition?.address) pos.address = state.livePosition.address;
      await persistPoint({ ...pos, source: 'gps' });
      state.lastBrowserFix = pos;
      await loadTimeline(false);
      startSilentBrowserGps();
      showToast(`Refined fix: ±${pos.accuracy !== null ? Math.round(pos.accuracy) : '?'}m`);
    },
    (err) => {
      el('gpsStatusText').textContent = 'Live Auto-Track';
      showToast(`GPS refine note: ${err.message}`);
    },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
  );
}

function createPinRowElement(pin, fromFullscreen = false) {
  const icon = CATEGORY_ICONS[pin.category] || '📍';
  const isSelected = state.selectedPinId === pin.id;
  const row = document.createElement('div');
  row.className = 'pin-row';

  const card = document.createElement('div');
  card.className = `pin-card ${isSelected ? 'selected' : ''}`;
  card.setAttribute('role', 'button');
  card.setAttribute('tabindex', '0');
  card.title = `Click to pin & highlight ${pin.name} on the map`;
  card.innerHTML = `
    <div class="pin-card-left">
      <span class="pin-card-icon">${isSelected ? '<span class="pin-3d-badge is-emerald" aria-hidden="true"></span>' : icon}</span>
      <div style="min-width:0">
        <div class="pin-card-title">${escapeHtml(pin.name)}</div>
        <div class="pin-card-coords">${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}</div>
        ${pin.address ? `<div class="pin-card-addr">${escapeHtml(pin.address)}</div>` : ''}
      </div>
    </div>
    <a class="mini-btn" href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener" style="text-decoration:none;flex-shrink:0;">Maps ↗</a>
  `;

  card.querySelector('a').addEventListener('click', (e) => e.stopPropagation());
  const activatePin = () => {
    if (fromFullscreen) closeFullViewModal();
    if (!fromFullscreen && state.selectedPinId === pin.id) {
      clearAllSelections();
      return;
    }
    selectPinnedLocation(pin.id);
  };
  card.addEventListener('click', activatePin);
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activatePin();
    }
  });

  const delBtn = document.createElement('button');
  delBtn.className = 'btn-del-pin';
  delBtn.type = 'button';
  delBtn.title = `Delete pin "${pin.name}"`;
  delBtn.textContent = '✕';
  delBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    deletePin(pin.id);
  });

  row.appendChild(card);
  row.appendChild(delBtn);
  return row;
}

function buildSelectedPinBanner(pin) {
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
    clearAllSelections();
  });
  return banner;
}

function renderPinsList() {
  const container = el('pinsList');
  if (state.pins.length === 0) {
    container.innerHTML =
      '<div class="empty-mini">No pinned locations yet. Click <strong>Pin Location</strong> above.</div>';
    return;
  }

  container.innerHTML = '';
  if (state.selectedPinId) {
    const selectedPin = state.pins.find((p) => p.id === state.selectedPinId);
    if (selectedPin) {
      container.appendChild(buildSelectedPinBanner(selectedPin));
    }
  }
  const orderedPins = [...state.pins].sort((a, b) => {
    if (a.id === state.selectedPinId) return -1;
    if (b.id === state.selectedPinId) return 1;
    return 0;
  });
  for (const pin of orderedPins) {
    container.appendChild(createPinRowElement(pin, false));
  }
}

function clearAllSelections() {
  state.selectedPointId = null;
  state.selectedPinId = null;
  state.keepSelectedPopupOpen = false;
  state.autoPanPopupOnce = false;
  if (state.map && typeof state.map.closePopup === 'function') {
    state.isRebuildingOverlays = true;
    state.map.closePopup();
    state.isRebuildingOverlays = false;
  }
  renderPinsList();
  renderTimelineFeed();
  renderMapOverlays();
  if (state.fullViewMode) renderFullViewContent();
}

function selectPinnedLocation(pinId) {
  state.selectedPinId = pinId;
  state.selectedPointId = null;
  state.keepSelectedPopupOpen = true;
  state.autoPanPopupOnce = false;
  const pin = state.pins.find((p) => p.id === pinId);
  if (pin && state.map) {
    if (state.mapMode === 'leaflet') state.map.setView([pin.lat, pin.lng], 18, { animate: false });
    else mapSetView(pin.lat, pin.lng, 18);
  }
  renderPinsList();
  renderTimelineFeed();
  renderMapOverlays();
  if (el('pinsList')) el('pinsList').scrollTop = 0;
}

function clearSelectedPoint() {
  clearAllSelections();
}

function selectTimelinePoint(pointId) {
  state.selectedPointId = pointId;
  state.selectedPinId = null;
  state.keepSelectedPopupOpen = true;
  state.autoPanPopupOnce = false;
  const pt = state.points.find((p) => p.id === pointId);
  if (pt && state.map) {
    if (state.mapMode === 'leaflet') state.map.setView([pt.lat, pt.lng], 18, { animate: false });
    else mapSetView(pt.lat, pt.lng, 18);
  }
  renderPinsList();
  renderTimelineFeed();
  renderMapOverlays();
  if (el('timelineFeed')) el('timelineFeed').scrollTop = 0;
}

function buildSelectedFixBanner(pt) {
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
    clearSelectedPoint();
  });
  return banner;
}

function createTimelineCardElement(pt, idx, fromFullscreen = false) {
  const isSelected = state.selectedPointId === pt.id;
  const coordStr = `${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}`;
  const card = document.createElement('div');
  card.className = `segment-card ${isSelected ? 'selected' : ''}`;
  card.addEventListener('click', () => {
    if (fromFullscreen) {
      closeFullViewModal();
      selectTimelinePoint(pt.id);
      return;
    }
    if (state.selectedPointId === pt.id) {
      clearAllSelections();
      return;
    }
    selectTimelinePoint(pt.id);
  });

  card.innerHTML = `
    <div class="segment-top">
      <div class="segment-title">${isSelected ? '<span class="pin-3d-badge" aria-hidden="true"></span> ' : ''}${idx === 0 ? 'Latest Position' : 'Tracked Fix'}</div>
      <div class="segment-time">${formatTime(pt.timestamp)}</div>
    </div>
    <div class="segment-coords">
      <span>${coordStr}</span>
      <div class="segment-actions">
        <a class="mini-btn" href="${googleMapsUrl(pt.lat, pt.lng)}" target="_blank" rel="noopener" style="text-decoration:none;">Maps ↗</a>
        <button class="mini-btn mini-btn-danger" type="button" data-del-point="${pt.id}" title="Delete this coordinate">✕</button>
      </div>
    </div>
    <div class="segment-meta">
      <span>${pt.accuracy !== null && pt.accuracy !== undefined ? `±${Math.round(pt.accuracy)}m` : ''}${pt.altitude && Number(pt.altitude) > 0 ? ` • ${Number(pt.altitude).toFixed(0)}m alt` : ''}${pt.address ? ` • ${escapeHtml(pt.address)}` : ''}</span>
    </div>
  `;

  card.querySelector('a').addEventListener('click', (e) => e.stopPropagation());
  card.querySelector('[data-del-point]').addEventListener('click', (e) => {
    e.stopPropagation();
    deleteTimelinePoint(pt.id);
  });
  return card;
}

function renderTimelineFeed() {
  const container = el('timelineFeed');
  if (state.points.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <p>No coordinates recorded for <strong>${escapeHtml(state.activeDate)}</strong> yet.</p>
        <p class="tiny-meta">Live auto-tracking is running and will record any lat/lng change automatically.</p>
      </div>`;
    return;
  }

  container.innerHTML = '';
  const frag = document.createDocumentFragment();

  if (state.selectedPointId) {
    const selectedPt = state.points.find((p) => p.id === state.selectedPointId);
    if (selectedPt) {
      frag.appendChild(buildSelectedFixBanner(selectedPt));
    }
  }

  const limit = Math.max(60, Number(state.timelineRenderLimit) || 60);
  const visiblePoints = state.points.slice(0, limit);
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
    item.appendChild(createTimelineCardElement(pt, idx, false));
    frag.appendChild(item);
  });

  if (state.points.length > visiblePoints.length) {
    const remaining = state.points.length - visiblePoints.length;
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'btn btn-sm btn-ghost';
    moreBtn.style.cssText = 'width:100%;margin-top:8px;justify-content:center;';
    moreBtn.textContent = `Load More Fixes (${remaining} older)`;
    moreBtn.addEventListener('click', () => {
      state.timelineRenderLimit = limit + 100;
      renderTimelineFeed();
    });
    frag.appendChild(moreBtn);
  }
  container.appendChild(frag);
}

function openFullViewModal(mode) {
  state.fullViewMode = mode;
  renderFullViewContent();
  el('fullViewModal')?.classList.remove('hidden');
}

function closeFullViewModal() {
  state.fullViewMode = null;
  el('fullViewModal')?.classList.add('hidden');
}

function renderFullViewContent() {
  const body = el('fullViewBody');
  const titleEl = el('fullViewTitle');
  const subEl = el('fullViewSubtitle');
  const clearBtn = el('fullViewClearBtn');
  if (!body || !titleEl || !subEl) return;

  body.innerHTML = '';
  if (state.fullViewMode === 'pins') {
    titleEl.textContent = `Pinned Locations (${state.pins.length})`;
    subEl.textContent = 'Click any pinned location to close full screen and pin it on the map.';
    clearBtn?.classList.add('hidden');
    if (state.pins.length === 0) {
      body.innerHTML = '<div class="empty-mini">No pinned locations yet.</div>';
      return;
    }
    if (state.selectedPinId) {
      const selectedPin = state.pins.find((p) => p.id === state.selectedPinId);
      if (selectedPin) body.appendChild(buildSelectedPinBanner(selectedPin));
    }
    const orderedPins = [...state.pins].sort((a, b) => {
      if (a.id === state.selectedPinId) return -1;
      if (b.id === state.selectedPinId) return 1;
      return 0;
    });
    for (const pin of orderedPins) {
      body.appendChild(createPinRowElement(pin, true));
    }
    return;
  }

  titleEl.textContent = `Coordinate Timeline (${state.points.length})`;
  subEl.textContent = 'Click any tracked fix to close full screen and pin its location on the map.';
  clearBtn?.classList.remove('hidden');
  if (state.points.length === 0) {
    body.innerHTML = '<div class="empty-mini">No coordinates recorded for this view yet.</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  if (state.selectedPointId) {
    const selectedPt = state.points.find((p) => p.id === state.selectedPointId);
    if (selectedPt) frag.appendChild(buildSelectedFixBanner(selectedPt));
  }
  const limit = Math.max(100, Number(state.fullViewRenderLimit) || 100);
  const visiblePoints = state.points.slice(0, limit);
  visiblePoints.forEach((pt, idx) => {
    frag.appendChild(createTimelineCardElement(pt, idx, true));
  });
  if (state.points.length > visiblePoints.length) {
    const remaining = state.points.length - visiblePoints.length;
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'btn btn-sm btn-ghost';
    moreBtn.style.cssText = 'width:100%;margin-top:8px;justify-content:center;';
    moreBtn.textContent = `Load More (${remaining} older)`;
    moreBtn.addEventListener('click', () => {
      state.fullViewRenderLimit = limit + 150;
      renderFullViewContent();
    });
    frag.appendChild(moreBtn);
  }
  body.appendChild(frag);
}

// ---------------- Pin Modal (Ask Name & Save Current Exact Lat/Lng) ----------------

function openPinModal() {
  if (!state.livePosition) {
    showToast('Waiting for your live coordinates…');
    return;
  }
  el('pinModalCoords').textContent = `${state.livePosition.lat.toFixed(6)}, ${state.livePosition.lng.toFixed(6)}`;
  el('pinNameInput').value = '';
  el('pinCategoryInput').value = 'pin';
  el('pinLocationModal').classList.remove('hidden');
  setTimeout(() => el('pinNameInput').focus(), 40);
}

async function savePinModal() {
  const name = el('pinNameInput').value.trim();
  if (!name) {
    showToast('Please enter a location name');
    el('pinNameInput').focus();
    return;
  }
  if (!state.livePosition) return;

  const resp = await fetch('/api/pins', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      category: el('pinCategoryInput').value || 'pin',
      lat: state.livePosition.lat,
      lng: state.livePosition.lng,
      accuracy: state.livePosition.accuracy,
      altitude: state.livePosition.altitude,
      address: state.livePosition.address || '',
      userId: state.profile?.id || '',
      userName: state.profile?.name || '',
      timestamp: new Date().toISOString(),
    }),
  });
  const data = await resp.json();
  if (!resp.ok) {
    showToast(data.error || 'Could not save pin');
    return;
  }
  if (state.profile?.id && data.pin) {
    const uid = state.profile.id;
    const cachedPins = getUserCacheJson('geotimeline_cache_pins', uid, []);
    setUserCacheJson('geotimeline_cache_pins', uid, [data.pin, ...cachedPins.filter((p) => p.id !== data.pin.id)]);
  }
  el('pinLocationModal').classList.add('hidden');
  await loadTimeline(false);
  showToast(`Pinned "${name}"`);
}

// ---------------- Date, Theme & Export ----------------

function syncDateNavUI() {
  const picker = el('datePicker');
  const overlay = el('dateAllOverlay');
  const todayBtn = el('btnTodayDay');
  const allBtn = el('btnAllDays');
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

function setActiveDate(nextDate) {
  state.activeDate = nextDate || getTodayDateKey();
  state.selectedPointId = null;
  syncDateNavUI();
  loadTimeline(false);
}

function shiftDate(deltaDays) {
  const base = state.activeDate === 'all' ? getTodayDateKey() : state.activeDate;
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(y, m - 1, d + deltaDays);
  const next = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  setActiveDate(next);
}

function invalidateTrackerMapSize() {
  if (state.mapMode === 'leaflet' && state.map && typeof state.map.invalidateSize === 'function') {
    state.map.invalidateSize({ pan: false });
  } else if (state.mapMode === 'google' && state.map && window.google?.maps?.event) {
    window.google.maps.event.trigger(state.map, 'resize');
  } else if (state.mapMode === 'canvas') {
    renderFallbackCanvas();
  }
}

function toggleTheme() {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', state.theme);
  el('btnThemeToggle').textContent = state.theme === 'dark' ? '☀ Light' : '🌙 Dark';
  if (state.mapMode === 'google' && state.map) {
    state.map.setOptions({ styles: state.theme === 'dark' ? GOOGLE_DARK_STYLE : null });
  } else if (state.mapMode === 'canvas') {
    renderFallbackCanvas();
  }
}

function getTrackerLayoutStorageKey(userId = state.profile?.id || '') {
  return userId ? `geotimeline_tracker_layout_u_${userId}` : 'geotimeline_tracker_layout_guest';
}

function bindEvents() {
  syncDateNavUI();
  const handlePickerChange = (e) => {
    if (!e.target.value) return;
    setActiveDate(e.target.value);
  };
  el('datePicker').addEventListener('change', handlePickerChange);
  el('datePicker').addEventListener('input', handlePickerChange);
  el('btnPrevDay').addEventListener('click', () => shiftDate(-1));
  el('btnNextDay').addEventListener('click', () => shiftDate(1));
  el('btnTodayDay')?.addEventListener('click', () => setActiveDate(getTodayDateKey()));
  el('btnAllDays').addEventListener('click', () => setActiveDate('all'));
  initDualSidebarResizers({
    workspaceSelector: '.workspace',
    leftSelector: '#trackerSidebar',
    leftResizerId: 'sidebarResizer',
    rightSelector: '#trackerRightSidebar',
    rightResizerId: 'rightSidebarResizer',
    mapStageSelector: '.map-stage',
    defaultLeftWidth: 395,
    defaultRightWidth: 355,
    onResize: invalidateTrackerMapSize,
    onCommitWidths: (widths) => state.layoutDesigner?.setWidths(widths),
  });
  state.layoutDesigner = initLayoutDesigner({
    storageKey: getTrackerLayoutStorageKey(),
    toggleButtonId: 'btnTrackerLayout',
    containerSelector: '#trackerSidebar',
    rightContainerSelector: '#trackerRightSidebar',
    workspaceSelector: '.workspace',
    mapControlsSelector: '.map-floating-controls',
    cloudScope: 'tracker',
    cloudUserId: state.profile?.id || '',
    onLayoutChange: () => {
      setTimeout(invalidateTrackerMapSize, 60);
    },
  });

  el('btnCopyCoords').addEventListener('click', () => {
    if (!state.livePosition) return showToast('Waiting for coordinates…');
    copyCoordinates(state.livePosition.lat, state.livePosition.lng);
  });

  el('btnPinLocation').addEventListener('click', openPinModal);
  el('btnRefineGps').addEventListener('click', refineAccuracyNow);
  el('btnClearTimeline').addEventListener('click', clearTimelineDay);
  el('btnExpandTimeline')?.addEventListener('click', () => openFullViewModal('timeline'));
  el('btnExpandPins')?.addEventListener('click', () => openFullViewModal('pins'));
  el('fullViewCloseBtn')?.addEventListener('click', closeFullViewModal);
  el('fullViewClearBtn')?.addEventListener('click', clearTimelineDay);
  el('fullViewModal')?.addEventListener('click', (e) => {
    if (e.target === el('fullViewModal')) closeFullViewModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!el('profileModal')?.classList.contains('hidden') && state.profile?.id) {
      state.creatingNewProfile = false;
      el('profileModal')?.classList.add('hidden');
      return;
    }
    if (state.fullViewMode) closeFullViewModal();
    else if (state.selectedPointId || state.selectedPinId) clearAllSelections();
  });
  el('btnProfile').addEventListener('click', openProfileModal);
  el('tabProfileCreateBtn')?.addEventListener('click', () => setProfileModalTab('create'));
  el('tabProfileRestoreBtn')?.addEventListener('click', () => setProfileModalTab('restore'));
  el('btnTopCloseProfileModal')?.addEventListener('click', () => {
    if (!state.profile?.id) return;
    state.creatingNewProfile = false;
    el('profileModal')?.classList.add('hidden');
  });
  el('btnRestoreProfileById')?.addEventListener('click', restoreProfileByUniqueId);
  el('profileRestoreIdInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') restoreProfileByUniqueId();
  });
  el('btnSwitchNewProfile')?.addEventListener('click', () => {
    state.creatingNewProfile = true;
    setProfileModalTab('create');
    el('profileNameInput').value = '';
    el('profileContactInput').value = '';
    if (el('profileRestoreIdInput')) el('profileRestoreIdInput').value = '';
    el('profileIdBadge')?.classList.add('hidden');
    el('newProfileHeroBanner')?.classList.remove('hidden');
    el('profileModalTabs')?.classList.remove('hidden');
    if (el('profileModalTitle')) el('profileModalTitle').textContent = 'Create New Account';
    if (el('profileModalSubtitle')) {
      el('profileModalSubtitle').textContent = 'Set up a new profile or sign in using an existing Unique ID.';
    }
    if (el('btnSaveProfileModal')) el('btnSaveProfileModal').textContent = 'Create & Launch →';
    el('btnSwitchNewProfile')?.classList.add('hidden');
    el('btnCancelNewProfile')?.classList.toggle('hidden', !state.profile?.id);
    setProfileEditingMode(true);
    updateProfileBadgePreview();
    el('profileNameInput').focus();
  });
  el('btnCancelNewProfile')?.addEventListener('click', () => {
    openProfileModal();
  });
  el('btnEditProfileMode')?.addEventListener('click', () => {
    setProfileEditingMode(true);
    el('profileNameInput')?.focus();
  });
  el('btnSaveProfileModal').addEventListener('click', saveProfileModal);
  el('profileNameInput').addEventListener('input', updateProfileBadgePreview);
  el('profileNameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveProfileModal();
  });
  el('profileColorSwatches').querySelectorAll('.color-swatch').forEach((swatch) => {
    swatch.addEventListener('click', () => {
      el('profileColorSwatches').querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('selected'));
      swatch.classList.add('selected');
      state.selectedProfileColor = swatch.getAttribute('data-color') || '#2563eb';
      updateProfileBadgePreview();
    });
  });
  el('btnProfileApplySolid')?.addEventListener('click', () => {
    const col = el('profileCustomColorA')?.value || '#2563eb';
    el('profileColorSwatches')?.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('selected'));
    state.selectedProfileColor = col;
    updateProfileBadgePreview();
  });
  el('btnProfileApplyGradient')?.addEventListener('click', () => {
    const colA = el('profileCustomColorA')?.value || '#2563eb';
    const colB = el('profileCustomColorB')?.value || '#06b6d4';
    el('profileColorSwatches')?.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('selected'));
    state.selectedProfileColor = `linear-gradient(135deg, ${colA}, ${colB})`;
    updateProfileBadgePreview();
  });
  el('profileCustomColorA')?.addEventListener('input', () => {
    const colA = el('profileCustomColorA').value;
    const colB = el('profileCustomColorB')?.value || '#06b6d4';
    el('profileColorSwatches')?.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('selected'));
    state.selectedProfileColor = String(state.selectedProfileColor).includes('gradient')
      ? `linear-gradient(135deg, ${colA}, ${colB})`
      : colA;
    updateProfileBadgePreview();
  });
  el('profileCustomColorB')?.addEventListener('input', () => {
    const colA = el('profileCustomColorA')?.value || '#2563eb';
    const colB = el('profileCustomColorB').value;
    el('profileColorSwatches')?.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('selected'));
    state.selectedProfileColor = `linear-gradient(135deg, ${colA}, ${colB})`;
    updateProfileBadgePreview();
  });
  function requestLocationPermissionFromGate() {
    const btn = el('btnAllowLocationGate');
    if (!navigator.geolocation) {
      showLocationPermissionGate('denied', 'Geolocation is unavailable in this browser.');
      return;
    }
    if (isNativeAndroidApp() && hasNativeLocationPerm() && !isNativeDeviceGpsOn()) {
      try {
        window.GeoTimelineNative?.openLocationSettings?.();
      } catch {
        // Ignore bridge mismatch
      }
      showLocationPermissionGate(
        'gps_off',
        'Your phone Location / GPS is turned off. Turn on Location to continue using GeoTimeline.'
      );
      return;
    }
    if (
      isNativeAndroidApp() &&
      !hasNativeLocationPerm() &&
      typeof window.GeoTimelineNative?.requestLocationPermission === 'function'
    ) {
      try {
        window.GeoTimelineNative.requestLocationPermission();
      } catch {
        // Fallback to standard browser prompt
      }
    }
    if (btn) {
      btn.disabled = true;
      btn.querySelector('span').textContent = 'Locating Your Device…';
    }
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        if (!checkNativeLocationStateAndGate()) {
          if (btn) btn.disabled = false;
          return;
        }
        const pos = buildGeoPosFromCoords(position);
        await handleIncomingBrowserFix(pos, { centerMap: true, forceAdopt: true });
        if (state.trackingActive) startSilentBrowserGps();
        applyTrackingStatusUI();
        if (btn) {
          btn.disabled = false;
          btn.querySelector('span').textContent = 'Allow Location Access';
        }
        showToast('Live location enabled!');
      },
      (err) => {
        if (btn) {
          btn.disabled = false;
          btn.querySelector('span').textContent = 'Allow Location Access';
        }
        if (isNativeAndroidApp() && !isNativeDeviceGpsOn()) {
          state.locationPermissionState = 'denied';
          showLocationPermissionGate(
            'gps_off',
            'Your phone Location / GPS is turned off. Turn on Location to continue using GeoTimeline.'
          );
          return;
        }
        if (hasNativeLocationPerm() && isNativeDeviceGpsOn() && (!err || err.code !== 1)) {
          state.locationPermissionState = 'granted';
          hideLocationPermissionGate();
          if (state.trackingActive) startSilentBrowserGps();
          applyTrackingStatusUI();
          showToast('Waiting for GPS satellite fix…');
          return;
        }
        const mode = err && err.code === 1 ? 'denied' : 'gps_off';
        const msg =
          err && err.code === 1
            ? 'Location access was blocked. Allow Location in your app/browser settings and enable Phone GPS to proceed.'
            : 'Unable to read GPS signal. Turn on Phone Location / High-Accuracy GPS and tap Retry.';
        showLocationPermissionGate(mode, msg);
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
    );
  }

  window.__onNativeLocationGranted = async () => {
    if (!checkNativeLocationStateAndGate()) return;
    state.locationPermissionState = 'granted';
    hideLocationPermissionGate();
    await captureImmediateGpsFix({ centerMap: true, forceAdopt: true });
    if (state.trackingActive) startSilentBrowserGps();
    applyTrackingStatusUI();
  };

  window.__onNativeLocationStateChanged = async (permOk, gpsOn) => {
    if (!permOk) {
      state.locationPermissionState = 'denied';
      state.latestSensorPos = null;
      stopSilentBrowserGps();
      showLocationPermissionGate(
        'denied',
        'Location permission was revoked. Allow Location permission to continue using GeoTimeline.'
      );
      applyTrackingStatusUI();
      return;
    }
    if (!gpsOn) {
      state.locationPermissionState = 'denied';
      state.latestSensorPos = null;
      stopSilentBrowserGps();
      showLocationPermissionGate(
        'gps_off',
        'Your phone Location / GPS is turned off. Turn on Location to continue using GeoTimeline.'
      );
      applyTrackingStatusUI();
      return;
    }
    state.locationPermissionState = 'granted';
    hideLocationPermissionGate();
    await captureImmediateGpsFix({ centerMap: !state.hasCenteredInitially, forceAdopt: true });
    if (state.trackingActive) startSilentBrowserGps();
    applyTrackingStatusUI();
  };

  el('btnAllowLocationGate')?.addEventListener('click', requestLocationPermissionFromGate);

  el('btnToggleTracking')?.addEventListener('click', toggleTrackingActive);

  el('btnInstallApp').addEventListener('click', triggerAppInstall);
  el('btnCloseInstallModal').addEventListener('click', () => {
    el('installHelpModal').classList.add('hidden');
  });

  el('btnCancelPinModal').addEventListener('click', () => {
    el('pinLocationModal').classList.add('hidden');
  });
  el('btnSavePinModal').addEventListener('click', savePinModal);
  el('pinNameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') savePinModal();
  });

  el('btnThemeToggle').addEventListener('click', toggleTheme);

  el('googleMapTypeSelect').addEventListener('change', (e) => {
    if (state.mapMode === 'google' && state.map) state.map.setMapTypeId(e.target.value);
  });

  el('leafletLayerSelect').addEventListener('change', () => {
    if (state.mapMode === 'leaflet' && state.map) {
      const provider = getSelectedTileProvider();
      if (state.tileLayer) state.map.removeLayer(state.tileLayer);
      state.tileLayer = L.tileLayer(provider.url, {
        maxZoom: 20,
        subdomains: provider.subdomains,
        attribution: provider.attribution,
      }).addTo(state.map);
    }
  });

  const setExportDropdownOpen = (open) => {
    const menu = el('exportDropdown');
    const trigger = el('btnExportMenu');
    if (menu) menu.classList.toggle('is-open', open);
    if (trigger) trigger.setAttribute('aria-expanded', String(Boolean(open)));
  };

  const setTrackerMenuOpen = (open) => {
    const toggle = el('trackerMenuToggle');
    const menu = el('trackerMenuDropdown');
    if (menu) menu.classList.toggle('is-open', open);
    if (toggle) toggle.setAttribute('aria-expanded', String(Boolean(open)));
  };

  el('trackerMenuToggle')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = el('trackerMenuDropdown')?.classList.contains('is-open');
    setTrackerMenuOpen(!isOpen);
  });

  el('trackerMenuDropdown')?.querySelectorAll('a, button').forEach((item) => {
    if (item.id === 'btnExportMenu') return;
    item.addEventListener('click', () => setTrackerMenuOpen(false));
  });

  const syncSettingsThemeButtonLabel = () => {
    const btn = el('btnSettingsThemeToggle');
    if (!btn) return;
    btn.textContent = state.theme === 'dark' ? '☀ Switch to Light' : '🌙 Switch to Dark';
  };

  const formatIntervalCaption = (sec) => {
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

  let settingsTelemetryTimer = null;
  const formatCompactInterval = (sec) => {
    if (sec >= 60 && sec % 60 === 0) return `${sec / 60}m`;
    return `${sec}s`;
  };

  const refreshSettings3dTelemetry = (pulse = false) => {
    const modal = el('trackerSettingsModal');
    const card = el('settings3dCard');
    if (!modal || modal.classList.contains('hidden') || !card) return;
    const sec = Math.max(1, Math.min(3600, Math.round(Number(state.trackerSettings?.trackIntervalSec || 5))));
    const intervalMs = sec * 1000;
    const isRunning = Boolean(state.trackingActive);
    card.classList.toggle('is-paused', !isRunning);
    if (pulse) {
      card.classList.remove('is-pulsing');
      void card.offsetWidth;
      card.classList.add('is-pulsing');
    }
    const labelStr = formatCompactInterval(sec);
    if (el('settings3dOrbLabel')) el('settings3dOrbLabel').textContent = labelStr;
    if (el('settings3dStatusText')) {
      el('settings3dStatusText').textContent = isRunning ? `EXACT ${labelStr.toUpperCase()} SYNC` : 'SYNC PAUSED';
    }
    const countdownEl = el('settings3dCountdown');
    const barEl = el('settings3dProgressBar');
    if (!isRunning) {
      if (countdownEl) countdownEl.textContent = 'Paused';
      if (barEl) barEl.style.width = '12%';
      return;
    }
    const targetAt = state.nextTickTargetAt || (state.lastFixRecordedAt || Date.now()) + intervalMs;
    const remainingMs = Math.max(0, targetAt - Date.now());
    const clampedRem = Math.min(intervalMs, remainingMs);
    const pct = Math.max(6, Math.min(100, ((intervalMs - clampedRem) / intervalMs) * 100));
    if (countdownEl) {
      if (clampedRem >= 60000) {
        const m = Math.floor(clampedRem / 60000);
        const s = Math.ceil((clampedRem % 60000) / 1000);
        countdownEl.textContent = `Next in ${m}m ${String(s).padStart(2, '0')}s`;
      } else {
        countdownEl.textContent = `Next in ${(clampedRem / 1000).toFixed(1)}s`;
      }
    }
    if (barEl) barEl.style.width = `${pct.toFixed(1)}%`;
  };
  window.__refreshSettings3dTelemetry = refreshSettings3dTelemetry;

  const stopSettingsTelemetryLoop = () => {
    if (settingsTelemetryTimer) {
      clearInterval(settingsTelemetryTimer);
      settingsTelemetryTimer = null;
    }
  };

  const renderTrackerIntervalUI = (forceShowCustom = false) => {
    const sec = Math.max(1, Math.min(3600, Math.round(Number(state.trackerSettings?.trackIntervalSec || 5))));
    const presets = [1, 5, 10, 30];
    const isPreset = presets.includes(sec);
    const pillsWrap = el('settingsIntervalPills');
    if (pillsWrap) {
      pillsWrap.querySelectorAll('.interval-pill').forEach((btn) => {
        const pVal = Number(btn.getAttribute('data-interval-sec'));
        const isCustomBtn = btn.getAttribute('data-interval-custom') === 'true';
        const active = isCustomBtn ? (forceShowCustom || !isPreset) : (!forceShowCustom && pVal === sec);
        btn.classList.toggle('is-active', active);
      });
    }
    const customWrap = el('settingsCustomIntervalWrap');
    if (customWrap) {
      customWrap.classList.toggle('hidden', !(forceShowCustom || !isPreset));
    }
    const unitSel = el('settingsCustomIntervalUnit');
    const valInput = el('settingsCustomIntervalInput');
    const useMinutes =
      state.lastCustomIntervalUnit === 'min'
        ? sec >= 60 && sec % 60 === 0
        : state.lastCustomIntervalUnit === 'sec'
          ? false
          : sec >= 60 && sec % 60 === 0;
    if (unitSel) unitSel.value = useMinutes ? 'min' : 'sec';
    if (valInput) {
      valInput.max = useMinutes ? '60' : '3600';
      valInput.placeholder = useMinutes ? '1–60' : '1–3600';
      valInput.value = String(useMinutes ? sec / 60 : sec);
    }
    if (el('settingsIntervalCaption')) {
      el('settingsIntervalCaption').textContent = `${formatIntervalCaption(sec)} • Max 60 min`;
    }
    refreshSettings3dTelemetry(false);
  };

  const getCustomIntervalSecondsFromUI = () => {
    const val = Number(el('settingsCustomIntervalInput')?.value);
    const unit = el('settingsCustomIntervalUnit')?.value || 'sec';
    if (!Number.isFinite(val) || val < 1) return null;
    if (unit === 'min') {
      if (val > 60) return null;
      return Math.round(val * 60);
    }
    if (val > 3600) return null;
    return Math.round(val);
  };

  const applyTrackerIntervalSec = async (nextSec) => {
    const clean = Math.max(1, Math.min(3600, Math.round(Number(nextSec) || 5)));
    state.trackerSettings.trackIntervalSec = clean;
    saveTrackerSettings();
    renderTrackerIntervalUI(false);
    restartSilentBrowserGps();
    restartTrackerPollTimer();
    syncNativeAndroidBridge();
    refreshSettings3dTelemetry(true);
    await saveTrackerSettingsToServer();
    const label = clean >= 60 && clean % 60 === 0 ? `${clean / 60}m` : `${clean}s`;
    showToast(`Tracking time frame set to ${label} exact`, { force: true });
  };

  const openTrackerSettingsModal = () => {
    if (el('settingsUserName')) {
      el('settingsUserName').textContent = state.profile?.name || 'Guest Profile';
    }
    renderStackedIdsBox(el('settingsUserIdsBox'), state.profile);
    renderTrackerIntervalUI(false);
    if (el('settingsMapLayerSelect')) {
      el('settingsMapLayerSelect').value =
        el('leafletLayerSelect')?.value || state.trackerSettings.mapLayer || 'google_streets';
    }
    if (el('settingsToastsToggle')) {
      el('settingsToastsToggle').checked = state.trackerSettings.toastsEnabled !== false;
    }
    syncSettingsThemeButtonLabel();
    el('trackerSettingsModal')?.classList.remove('hidden');
    refreshSettings3dTelemetry(false);
    stopSettingsTelemetryLoop();
    settingsTelemetryTimer = setInterval(() => refreshSettings3dTelemetry(false), 250);
  };

  const closeTrackerSettingsModal = () => {
    stopSettingsTelemetryLoop();
    el('trackerSettingsModal')?.classList.add('hidden');
  };

  // Interactive 3D Card Tilt & Stepper Actions inside Tracker Settings
  const card3d = el('settings3dCard');
  if (card3d) {
    card3d.addEventListener('pointermove', (e) => {
      const rect = card3d.getBoundingClientRect();
      const px = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const py = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
      const rotY = (px - 0.5) * 14;
      const rotX = (0.5 - py) * 12;
      card3d.style.transform = `rotateX(${rotX.toFixed(1)}deg) rotateY(${rotY.toFixed(1)}deg)`;
      card3d.style.setProperty('--glare-x', `${(px * 100).toFixed(0)}%`);
      card3d.style.setProperty('--glare-y', `${(py * 100).toFixed(0)}%`);
    });
    card3d.addEventListener('pointerleave', () => {
      card3d.style.transform = '';
    });
  }
  const triggerSettings3dPulse = async () => {
    refreshSettings3dTelemetry(true);
    const pos = await captureImmediateGpsFix({ centerMap: false, forceAdopt: true });
    if (pos) {
      showToast(`Instant GPS fix captured (±${pos.accuracy !== null ? Math.round(pos.accuracy) : '?'}m)`, { force: true });
    }
  };
  el('btnSettings3dOrb')?.addEventListener('click', triggerSettings3dPulse);
  el('btnSettings3dPulse')?.addEventListener('click', triggerSettings3dPulse);
  const STEP_CADENCES = [1, 3, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
  el('btnSettings3dSlower')?.addEventListener('click', () => {
    const cur = state.trackerSettings?.trackIntervalSec || 5;
    const prev = [...STEP_CADENCES].reverse().find((v) => v < cur) ?? 1;
    applyTrackerIntervalSec(prev);
  });
  el('btnSettings3dFaster')?.addEventListener('click', () => {
    const cur = state.trackerSettings?.trackIntervalSec || 5;
    const next = STEP_CADENCES.find((v) => v > cur) ?? 3600;
    applyTrackerIntervalSec(next);
  });

  el('btnTrackerSettings')?.addEventListener('click', openTrackerSettingsModal);
  el('btnCloseTrackerSettings')?.addEventListener('click', closeTrackerSettingsModal);
  el('btnSaveTrackerSettings')?.addEventListener('click', async () => {
    if (!el('settingsCustomIntervalWrap')?.classList.contains('hidden')) {
      const inp = el('settingsCustomIntervalInput');
      const unit = el('settingsCustomIntervalUnit')?.value || 'sec';
      const maxVal = unit === 'min' ? 60 : 3600;
      if (inp && Number(inp.value) > maxVal) {
        showToast(
          unit === 'min' ? 'Max tracking time frame is 60 minutes (3600s).' : 'Max tracking time frame is 3600 seconds (60m).',
          { force: true }
        );
        inp.value = String(maxVal);
        return;
      }
      const customSec = getCustomIntervalSecondsFromUI();
      if (customSec && customSec !== state.trackerSettings.trackIntervalSec) {
        await applyTrackerIntervalSec(customSec);
      }
    }
    await saveTrackerSettingsToServer();
    closeTrackerSettingsModal();
    showToast('Settings saved.', { force: true });
  });
  el('trackerSettingsModal')?.addEventListener('click', (e) => {
    if (e.target === el('trackerSettingsModal')) closeTrackerSettingsModal();
  });
  el('btnSettingsEditProfile')?.addEventListener('click', () => {
    closeTrackerSettingsModal();
    openProfileModal();
  });
  el('settingsIntervalPills')?.querySelectorAll('.interval-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.getAttribute('data-interval-custom') === 'true') {
        renderTrackerIntervalUI(true);
        el('settingsCustomIntervalInput')?.focus();
        return;
      }
      state.lastCustomIntervalUnit = '';
      const sec = Number(btn.getAttribute('data-interval-sec'));
      if (Number.isFinite(sec) && sec >= 1) applyTrackerIntervalSec(sec);
    });
  });
  el('settingsCustomIntervalUnit')?.addEventListener('change', (e) => {
    const unit = e.target.value;
    state.lastCustomIntervalUnit = unit;
    const inp = el('settingsCustomIntervalInput');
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
  });
  el('settingsCustomIntervalInput')?.addEventListener('input', () => {
    const inp = el('settingsCustomIntervalInput');
    const unit = el('settingsCustomIntervalUnit')?.value || 'sec';
    const maxVal = unit === 'min' ? 60 : 3600;
    if (inp && Number(inp.value) > maxVal) {
      inp.value = String(maxVal);
      showToast(
        unit === 'min' ? 'Maximum time frame is 60 minutes (3600 seconds).' : 'Maximum time frame is 3600 seconds (60 minutes).',
        { force: true }
      );
    }
  });
  el('btnApplyCustomInterval')?.addEventListener('click', () => {
    const unit = el('settingsCustomIntervalUnit')?.value || 'sec';
    state.lastCustomIntervalUnit = unit;
    const customSec = getCustomIntervalSecondsFromUI();
    if (!customSec) {
      showToast(
        unit === 'min' ? 'Enter between 1 and 60 minutes (max 60m).' : 'Enter between 1 and 3600 seconds (max 60m).',
        { force: true }
      );
      return;
    }
    applyTrackerIntervalSec(customSec);
  });
  el('settingsCustomIntervalInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') el('btnApplyCustomInterval')?.click();
  });
  el('settingsMapLayerSelect')?.addEventListener('change', (e) => {
    state.trackerSettings.mapLayer = e.target.value;
    saveTrackerSettings();
    const layerSel = el('leafletLayerSelect');
    if (layerSel) {
      layerSel.value = e.target.value;
      layerSel.dispatchEvent(new Event('change'));
    }
    saveTrackerSettingsToServer();
  });
  el('settingsToastsToggle')?.addEventListener('change', (e) => {
    state.trackerSettings.toastsEnabled = Boolean(e.target.checked);
    saveTrackerSettings();
    saveTrackerSettingsToServer();
    if (state.trackerSettings.toastsEnabled) showToast('Popup notifications enabled.', { force: true });
  });
  el('btnSettingsThemeToggle')?.addEventListener('click', () => {
    toggleTheme();
    syncSettingsThemeButtonLabel();
    saveTrackerSettingsToServer();
  });
  el('btnSettingsResetLayout')?.addEventListener('click', () => {
    state.layoutDesigner?.resetLayout();
    closeTrackerSettingsModal();
    showToast('Layout reset to default.', { force: true });
  });
  el('btnSettingsDeleteProfile')?.addEventListener('click', () => {
    closeTrackerSettingsModal();
    deleteOwnProfile();
  });
  el('btnTrackerLogout')?.addEventListener('click', logoutUserSession);

  el('btnExportMenu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = el('exportDropdown')?.classList.contains('is-open');
    setExportDropdownOpen(!isOpen);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!el('trackerSettingsModal')?.classList.contains('hidden')) {
      closeTrackerSettingsModal();
      return;
    }
    if (el('trackerMenuDropdown')?.classList.contains('is-open')) {
      setTrackerMenuOpen(false);
    }
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.dropdown')) setExportDropdownOpen(false);
    const tMenu = el('trackerMenuDropdown');
    const tToggle = el('trackerMenuToggle');
    if (tMenu?.classList.contains('is-open') && !tMenu.contains(e.target) && !tToggle?.contains(e.target)) {
      setTrackerMenuOpen(false);
    }
    if (state.selectedPointId || state.selectedPinId) {
      const insideSelectable = e.target.closest(
        '.pin-row, .segment-card, .selected-fix-banner, .leaflet-popup, .leaflet-marker-icon, .leaflet-interactive, .leaflet-control, .fullscreen-sheet, .modal, .toast, #map'
      );
      if (!insideSelectable) {
        clearAllSelections();
      }
    }
  });
  el('toastCloseBtn')?.addEventListener('click', hideToast);
  el('toast')?.addEventListener('mouseenter', () => clearTimeout(showToast._t));

  el('exportDropdown')?.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const fmt = btn.getAttribute('data-export');
      setExportDropdownOpen(false);
      setTrackerMenuOpen(false);
      await exportTimeline(fmt);
    });
  });

  el('btnFitRoute').addEventListener('click', () => {
    const coords = state.chronologicalPoints.map((p) => [p.lat, p.lng]);
    if (coords.length > 0) mapFitBounds(coords);
    else if (state.livePosition) mapSetView(state.livePosition.lat, state.livePosition.lng, 17);
  });

  el('gpsStatusBadge').addEventListener('click', (e) => {
    if (!state.livePosition) {
      e.preventDefault();
      showToast('Waiting for live GPS coordinates…');
    }
  });

  initDraggableLocateMeButton();
}

function initDraggableLocateMeButton() {
  const btn = el('floatingLocateMeBtn');
  if (!btn) return;

  const STORAGE_KEY = 'geotimeline_locate_me_btn_pos';

  const applyClampedPos = (left, top) => {
    const rect = btn.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    const clampedLeft = Math.min(Math.max(8, left), maxLeft);
    const clampedTop = Math.min(Math.max(8, top), maxTop);
    btn.style.left = `${clampedLeft}px`;
    btn.style.top = `${clampedTop}px`;
    btn.style.right = 'auto';
    btn.style.bottom = 'auto';
    return { left: clampedLeft, top: clampedTop };
  };

  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      applyClampedPos(saved.left, saved.top);
    }
  } catch {
    // Ignore storage errors
  }

  window.addEventListener('resize', () => {
    if (btn.style.left && btn.style.top) {
      applyClampedPos(parseFloat(btn.style.left), parseFloat(btn.style.top));
    }
  });

  let dragging = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let originLeft = 0;
  let originTop = 0;

  btn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const rect = btn.getBoundingClientRect();
    dragging = true;
    moved = false;
    startX = e.clientX;
    startY = e.clientY;
    originLeft = rect.left;
    originTop = rect.top;
    btn.classList.add('is-pressed');
    btn.setPointerCapture(e.pointerId);
  });

  btn.addEventListener('pointermove', (e) => {
    if (!dragging) {
      if (e.pointerType === 'mouse') {
        const rect = btn.getBoundingClientRect();
        const nx = (e.clientX - rect.left) / rect.width - 0.5;
        const ny = (e.clientY - rect.top) / rect.height - 0.5;
        btn.style.transform = `perspective(600px) rotateX(${(-ny * 14 + 8).toFixed(1)}deg) rotateY(${(nx * 16).toFixed(1)}deg) translateY(-4px) scale(1.04)`;
      }
      return;
    }

    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!moved && Math.hypot(dx, dy) >= 6) {
      moved = true;
      btn.classList.remove('is-pressed');
      btn.classList.add('is-dragging');
      btn.style.transform = '';
    }
    if (moved) {
      applyClampedPos(originLeft + dx, originTop + dy);
    }
  });

  btn.addEventListener('pointerleave', () => {
    if (!dragging) btn.style.transform = '';
  });

  const locateOnInAppMap = () => {
    if (!state.livePosition) {
      showToast('Waiting for your current location…');
      return;
    }
    btn.classList.remove('is-locating');
    void btn.offsetWidth;
    btn.classList.add('is-locating');
    setTimeout(() => btn.classList.remove('is-locating'), 700);
    mapSetView(state.livePosition.lat, state.livePosition.lng, 18);
    if (window.innerWidth <= 900) {
      document.querySelector('.map-stage')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    showToast('Centered on your current location');
  };

  const finishPointer = (e, cancelled = false) => {
    if (!dragging) return;
    dragging = false;
    btn.classList.remove('is-pressed', 'is-dragging');
    btn.style.transform = '';
    if (btn.hasPointerCapture(e.pointerId)) {
      btn.releasePointerCapture(e.pointerId);
    }
    if (moved) {
      const pos = applyClampedPos(parseFloat(btn.style.left), parseFloat(btn.style.top));
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(pos));
      } catch {
        // Ignore storage errors
      }
    } else if (!cancelled) {
      locateOnInAppMap();
    }
  };

  btn.addEventListener('pointerup', (e) => finishPointer(e, false));
  btn.addEventListener('pointercancel', (e) => finishPointer(e, true));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      locateOnInAppMap();
    }
  });
}

async function syncServerLatestFix() {
  if (!state.trackingActive) return;
  try {
    const resp = await fetch('/api/latest');
    if (!resp.ok) return;
    const data = await resp.json();
    if (
      data.latest &&
      (!state.profile?.id || !data.latest.userId || data.latest.userId === state.profile.id)
    ) {
      await updateLiveHud(data.latest, state.browserGpsActive ? 'Live GPS' : 'Live Auto-Track');
    }
  } catch {
    // Ignore transient errors
  }
}

async function exportTimeline(format) {
  const datePart = state.activeDate || 'all';
  const userQuery = state.profile?.id ? `&userId=${encodeURIComponent(state.profile.id)}` : '';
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
  const slugBase = (state.profile?.name || 'timeline')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'user';
  const filename = `${slugBase}-timeline-${datePart}.${ext}`;
  const exportBtn = el('btnExportMenu');
  const toastEl = el('toast');
  if (exportBtn) {
    exportBtn.classList.remove('is-exported');
    exportBtn.classList.add('is-exporting');
    exportBtn.textContent = '⏳ Exporting…';
  }
  toastEl?.classList.add('is-downloading');
  showToast(`Downloading ${filename}…`);

  try {
    const [resp] = await Promise.all([
      fetch(url),
      new Promise((r) => setTimeout(r, 450)),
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
    if (exportBtn) {
      exportBtn.classList.remove('is-exporting');
      exportBtn.classList.add('is-exported');
      exportBtn.textContent = '✓ Exported';
      setTimeout(() => {
        exportBtn.classList.remove('is-exported');
        exportBtn.textContent = 'Export ▾';
      }, 1800);
    }
    showToast(`Downloaded ${filename}`);
  } catch {
    toastEl?.classList.remove('is-downloading');
    if (exportBtn) {
      exportBtn.classList.remove('is-exporting');
      exportBtn.textContent = 'Export ▾';
    }
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast(`Downloading ${filename}…`);
  }
}

const TRACKING_ACTIVE_STORAGE_KEY = 'geotimeline_tracking_active';

function getTrackingStorageKey(userId = state.profile?.id || '') {
  return userId ? `${TRACKING_ACTIVE_STORAGE_KEY}_${userId}` : TRACKING_ACTIVE_STORAGE_KEY;
}

function stopSilentBrowserGps() {
  if (state.watchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(state.watchId);
  }
  if (state.gpsPollTimer) {
    clearTimeout(state.gpsPollTimer);
    clearInterval(state.gpsPollTimer);
    state.gpsPollTimer = null;
  }
  state.nextTickTargetAt = 0;
  state.watchId = null;
  state.browserGpsActive = false;
}

function applyTrackingStatusUI() {
  const active = state.trackingActive;
  const toggleBtn = el('btnToggleTracking');
  const pulseDot = el('trackerPulseDot');
  const gpsBadge = el('gpsStatusBadge');
  const gpsText = el('gpsStatusText');

  if (toggleBtn) {
    toggleBtn.classList.toggle('is-running', active);
    toggleBtn.classList.toggle('is-stopped', !active);
    toggleBtn.textContent = active ? '⏹ Stop' : '▶ Start';
    toggleBtn.title = active ? 'Stop live GPS tracking' : 'Start live GPS tracking';
  }
  if (pulseDot) pulseDot.classList.toggle('is-stopped', !active);
  if (gpsBadge) {
    gpsBadge.classList.toggle('active', active);
    gpsBadge.classList.toggle('is-stopped', !active);
  }
  if (gpsText) {
    gpsText.textContent = active
      ? state.browserGpsActive
        ? 'Live GPS'
        : 'Live Auto-Track'
      : 'Last Location';
  }
}

async function syncTrackingStateFromServer() {
  const userId = state.profile?.id || '';
  if (!userId) return;
  const key = getTrackingStorageKey(userId);
  let active = true;
  let hasLocalChoice = false;
  try {
    const stored = localStorage.getItem(key);
    if (stored === 'false' || stored === 'true') {
      active = stored === 'true';
      hasLocalChoice = true;
    }
  } catch {
    // Ignore storage error
  }
  try {
    const resp = await fetch(`/api/tracking?userId=${encodeURIComponent(userId)}`, {
      cache: 'no-store',
    });
    if (resp.ok) {
      const data = await resp.json();
      if (typeof data.active === 'boolean' && (data.persistent !== false || !hasLocalChoice)) {
        active = data.active;
        localStorage.setItem(key, String(active));
      }
      if (data.user && state.profile) {
        const profileUpdated =
          data.user.name !== state.profile.name ||
          (data.user.contact || '') !== (state.profile.contact || '') ||
          (data.user.avatarColor || '') !== (state.profile.avatarColor || '');
        if (profileUpdated) {
          state.profile = { ...state.profile, ...data.user };
          saveActiveTabProfile(state.profile);
          renderProfileChip();
        }
      }
      if (Number.isFinite(Number(data.trackIntervalSec)) && Number(data.trackIntervalSec) >= 1) {
        const srvSec = Math.min(3600, Math.max(1, Math.round(Number(data.trackIntervalSec))));
        if (state.trackerSettings.trackIntervalSec !== srvSec) {
          state.trackerSettings.trackIntervalSec = srvSec;
          saveTrackerSettings();
          restartSilentBrowserGps();
          restartTrackerPollTimer();
        }
      }
      if (data.settings && typeof data.settings === 'object') {
        let changedSettings = false;
        if (data.settings.mapLayer && data.settings.mapLayer !== state.trackerSettings.mapLayer) {
          state.trackerSettings.mapLayer = data.settings.mapLayer;
          changedSettings = true;
          const layerSel = el('leafletLayerSelect');
          if (layerSel && layerSel.value !== data.settings.mapLayer) {
            layerSel.value = data.settings.mapLayer;
            layerSel.dispatchEvent(new Event('change'));
          }
        }
        if (typeof data.settings.toastsEnabled === 'boolean' && data.settings.toastsEnabled !== state.trackerSettings.toastsEnabled) {
          state.trackerSettings.toastsEnabled = data.settings.toastsEnabled;
          changedSettings = true;
        }
        if (data.settings.theme && ['dark', 'light'].includes(data.settings.theme) && data.settings.theme !== state.theme) {
          state.theme = data.settings.theme === 'dark' ? 'light' : 'dark';
          toggleTheme();
        }
        if (changedSettings) saveTrackerSettings();
      }
    }
  } catch {
    // Keep cached state offline
  }
  const changed = state.trackingActive !== active;
  state.trackingActive = active;
  if (!active) {
    stopSilentBrowserGps();
  } else if (changed) {
    await tryAutoStartBrowserGps();
  }
  applyTrackingStatusUI();
  syncNativeAndroidBridge();
}

async function toggleTrackingActive() {
  const userId = state.profile?.id || '';
  if (!userId) return;
  const key = getTrackingStorageKey(userId);
  const next = !state.trackingActive;
  state.trackingActive = next;
  try {
    localStorage.setItem(key, String(next));
  } catch {
    // Ignore storage error
  }

  if (next) {
    await tryAutoStartBrowserGps();
  } else {
    stopSilentBrowserGps();
  }
  applyTrackingStatusUI();
  syncNativeAndroidBridge();

  try {
    await fetch('/api/tracking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, active: next }),
    });
  } catch {
    // Local pause still active
  }
  showToast(next ? 'Live location tracking started' : 'Tracking paused — showing Last Location');
}

async function tryAutoStartBrowserGps() {
  if (!navigator.geolocation) {
    showLocationPermissionGate('denied', 'Browser Geolocation is unavailable in this browser.');
    return;
  }

  if (isNativeAndroidApp()) {
    if (!checkNativeLocationStateAndGate()) {
      return;
    }
    state.locationPermissionState = 'granted';
    hideLocationPermissionGate();
    await captureImmediateGpsFix({ centerMap: true, forceAdopt: true, enforceGateOnDeny: true });
    if (state.trackingActive && state.locationPermissionState === 'granted') {
      startSilentBrowserGps();
    }
    applyTrackingStatusUI();
    return;
  }

  if (navigator.permissions) {
    try {
      const perm = await navigator.permissions.query({ name: 'geolocation' });
      state.locationPermissionState = perm.state;
      if (!perm._geoListenerAttached) {
        perm._geoListenerAttached = true;
        perm.onchange = async () => {
          state.locationPermissionState = perm.state;
          if (perm.state !== 'granted' && !window.GeoTimelineNative?.hasLocationPermission?.()) {
            stopSilentBrowserGps();
            showLocationPermissionGate(perm.state === 'denied' ? 'denied' : 'prompt');
            applyTrackingStatusUI();
          } else {
            hideLocationPermissionGate();
            await captureImmediateGpsFix({ centerMap: true, forceAdopt: true });
            if (state.trackingActive) startSilentBrowserGps();
            applyTrackingStatusUI();
          }
        };
      }

      if (perm.state === 'granted') {
        hideLocationPermissionGate();
        await captureImmediateGpsFix({ centerMap: true, forceAdopt: true });
        if (state.trackingActive) startSilentBrowserGps();
        applyTrackingStatusUI();
        return;
      }

      if (perm.state === 'denied') {
        showLocationPermissionGate('denied');
        return;
      }
      // On 'prompt' (common in Android WebView even when OS granted), test silently first before blocking UI
    } catch {
      // Fallback when Permissions API cannot query geolocation
    }
  }

  const pos = await captureImmediateGpsFix({ centerMap: true, forceAdopt: true, enforceGateOnDeny: true });
  if (pos) {
    if (state.trackingActive) startSilentBrowserGps();
    applyTrackingStatusUI();
  } else if (state.locationPermissionState !== 'granted' && !window.GeoTimelineNative?.hasLocationPermission?.()) {
    showLocationPermissionGate(state.locationPermissionState === 'denied' ? 'denied' : 'prompt');
  }
}

const PROFILE_STORAGE_KEY = 'geotimeline_profile';
const KNOWN_PROFILES_KEY = 'geotimeline_known_profiles';

function rememberKnownProfile(user) {
  if (!user || !user.id) return;
  try {
    const map = JSON.parse(localStorage.getItem(KNOWN_PROFILES_KEY) || '{}');
    map[user.id] = {
      id: user.id,
      userCode: user.userCode || '',
      name: user.name || '',
      contact: user.contact || '',
      avatarColor: user.avatarColor || '#2563eb',
    };
    localStorage.setItem(KNOWN_PROFILES_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage errors
  }
}

function findKnownProfile(identifier) {
  const clean = String(identifier || '').trim();
  if (!clean) return null;
  const upper = clean.toUpperCase();
  const withBa = upper.startsWith('BA-') || upper.startsWith('GT-') ? upper : `BA-${upper}`;
  const withGt = upper.startsWith('GT-') || upper.startsWith('BA-') ? upper : `GT-${upper}`;
  try {
    const map = JSON.parse(localStorage.getItem(KNOWN_PROFILES_KEY) || '{}');
    if (map[clean]) return map[clean];
    for (const u of Object.values(map)) {
      if (u.id?.toLowerCase() === clean.toLowerCase()) return u;
      if (
        u.userCode &&
        (u.userCode.toUpperCase() === upper ||
          u.userCode.toUpperCase() === withBa ||
          u.userCode.toUpperCase() === withGt)
      ) {
        return u;
      }
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

async function rehydrateUserToContainer() {
  if (!state.profile?.id || state._rehydrating) return;
  state._rehydrating = true;
  try {
    await fetch('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: state.profile.id,
        userCode: state.profile.userCode,
        name: state.profile.name,
        contact: state.profile.contact || '',
        avatarColor: state.profile.avatarColor || '#2563eb',
        trackingActive: state.trackingActive,
      }),
    });
    const cachedRaw = localStorage.getItem(`geotimeline_cache_points_${state.profile.id}`);
    const cachedPts = JSON.parse(cachedRaw || '[]');
    if (Array.isArray(cachedPts) && cachedPts.length > 0) {
      await fetch('/api/points/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ points: cachedPts }),
      });
    }
    const cachedPins = JSON.parse(localStorage.getItem(`geotimeline_cache_pins_${state.profile.id}`) || '[]');
    if (Array.isArray(cachedPins)) {
      for (const pin of cachedPins) {
        await fetch('/api/pins', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...pin, userId: state.profile.id, userName: state.profile.name }),
        });
      }
    }
  } catch {
    // Ignore transient rehydration error
  } finally {
    state._rehydrating = false;
  }
}

function saveActiveTabProfile(user) {
  try {
    sessionStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(user));
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(user));
    rememberKnownProfile(user);
  } catch {
    // Ignore storage errors
  }
  syncNativeAndroidBridge();
}

function handleDeletedUserRedirect() {
  const deletedId = state.profile?.id || '';
  state.profile = null;
  state.points = [];
  state.pins = [];
  stopSilentBrowserGps();
  try {
    sessionStorage.removeItem(PROFILE_STORAGE_KEY);
    if (deletedId) {
      localStorage.removeItem(`geotimeline_cache_points_${deletedId}`);
      localStorage.removeItem(`geotimeline_cache_pins_${deletedId}`);
      localStorage.removeItem(`geotimeline_deleted_points_${deletedId}`);
      localStorage.removeItem(`geotimeline_deleted_pins_${deletedId}`);
      localStorage.removeItem(`geotimeline_cleared_before_${deletedId}`);
      const map = JSON.parse(localStorage.getItem(KNOWN_PROFILES_KEY) || '{}');
      delete map[deletedId];
      localStorage.setItem(KNOWN_PROFILES_KEY, JSON.stringify(map));
    }
    const localRaw = JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) || 'null');
    if (!localRaw || !deletedId || localRaw.id === deletedId) {
      localStorage.removeItem(PROFILE_STORAGE_KEY);
    }
  } catch {
    localStorage.removeItem(PROFILE_STORAGE_KEY);
  }
  syncNativeAndroidBridge();
  window.location.replace('/');
}

async function logoutUserSession() {
  if (!state.profile?.id) return;
  const confirmed = await showConfirmPop(
    `Sign out of "${state.profile.name}"? You can log back in anytime using your Unique ID (${state.profile.userCode || state.profile.id}).`,
    { title: 'Sign Out', confirmText: 'Yes, Logout', cancelText: 'Stay', mode: 'logout' }
  );
  if (!confirmed) return;
  stopSilentBrowserGps();
  state.profile = null;
  state.points = [];
  state.pins = [];
  syncNativeAndroidBridge();
  try {
    sessionStorage.removeItem(PROFILE_STORAGE_KEY);
    localStorage.removeItem(PROFILE_STORAGE_KEY);
  } catch {
    // Ignore storage error
  }
  window.location.replace('/');
}

async function deleteOwnProfile() {
  const uid = state.profile?.id;
  if (!uid) return;
  const confirmed = await showConfirmPop(
    `Permanently delete "${state.profile.name}" (${state.profile.userCode || uid}) and all your tracked coordinates and pins? This cannot be undone.`,
    { title: 'Delete Profile', confirmText: 'Yes, Delete', cancelText: 'No', mode: 'delete' }
  );
  if (!confirmed) return;
  try {
    await fetch(`/api/users/${encodeURIComponent(uid)}`, { method: 'DELETE' });
  } catch {
    // Proceed with local cleanup even if offline
  }
  handleDeletedUserRedirect();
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

const COPY_ID_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;

function renderStackedIdsBox(container, user) {
  if (!container) return;
  if (!user?.id) {
    container.innerHTML = '<span class="tiny-meta">No active profile</span>';
    return;
  }
  const code = user.userCode || `BA-${user.id.replace(/^usr_/i, '').slice(0, 6).toUpperCase()}`;
  const items = [code, user.id];
  container.innerHTML = '';
  for (const val of items) {
    const row = document.createElement('div');
    row.className = 'id-stack-row';
    const textSpan = document.createElement('span');
    textSpan.className = 'id-stack-val';
    textSpan.textContent = val;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-copy-coord-icon';
    copyBtn.title = `Copy ${val}`;
    copyBtn.setAttribute('aria-label', `Copy ${val}`);
    copyBtn.innerHTML = COPY_ID_SVG;
    copyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(val);
        showToast(`Copied ${val}`, { force: true });
      } catch {
        showToast(val, { force: true });
      }
    });
    row.appendChild(textSpan);
    row.appendChild(copyBtn);
    container.appendChild(row);
  }
}

function formatShortName(name, maxVisible = 7) {
  const clean = String(name || '').trim();
  if (!clean) return 'User';
  return clean.length > maxVisible ? `${clean.slice(0, maxVisible)}...` : clean;
}

function renderProfileChip() {
  const dot = el('profileAvatarDot');
  const label = el('profileNameChip');
  const btn = el('btnProfile');
  const logoutBtn = el('btnTrackerLogout');
  const delProfileBtn = el('btnSettingsDeleteProfile');
  if (!dot || !label) return;
  const isLoggedIn = Boolean(state.profile?.id && state.profile?.name);
  if (logoutBtn) logoutBtn.classList.toggle('hidden', !isLoggedIn);
  if (delProfileBtn) delProfileBtn.classList.toggle('hidden', !isLoggedIn);
  if (state.profile?.name) {
    const bg = state.profile.avatarColor || '#2563eb';
    const fullName = String(state.profile.name).trim();
    dot.textContent = fullName[0].toUpperCase();
    dot.classList.remove('is-two-char');
    dot.style.background = bg;
    dot.style.color = getContrastTextColor(bg);
    label.textContent = formatShortName(fullName, 7);
    label.title = fullName;
    if (btn) {
      btn.title = state.profile.userCode ? `${fullName} (${state.profile.userCode})` : fullName;
    }
  } else {
    dot.textContent = 'BA';
    dot.classList.add('is-two-char');
    dot.style.background = '#64748b';
    dot.style.color = '#ffffff';
    label.textContent = 'Set Profile';
  }
}

function loadProfileFromStorage() {
  try {
    const raw = sessionStorage.getItem(PROFILE_STORAGE_KEY) || localStorage.getItem(PROFILE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.id && parsed.name) {
        state.profile = parsed;
        state.selectedProfileColor = parsed.avatarColor || '#2563eb';
        sessionStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(parsed));
      }
    }
  } catch {
    // Ignore storage errors
  }
  renderProfileChip();
}

function updateProfileBadgePreview() {
  const dot = el('profileBadgePreview');
  const typedName = state.creatingNewProfile
    ? el('profileNameInput')?.value.trim() || ''
    : el('profileNameInput')?.value.trim() || state.profile?.name || '';
  const colorVal = state.selectedProfileColor || '#2563eb';
  if (dot) {
    dot.textContent = typedName ? typedName[0].toUpperCase() : 'BA';
    dot.classList.toggle('is-two-char', !typedName);
    dot.style.background = colorVal;
    dot.style.color = getContrastTextColor(colorVal);
  }
  const isGrad = String(colorVal).includes('gradient');
  el('btnProfileApplySolid')?.classList.toggle('is-active', !isGrad);
  el('btnProfileApplyGradient')?.classList.toggle('is-active', isGrad);
  el('profileColorWellB')?.classList.toggle('hidden', !isGrad);

  const hexMatches = String(colorVal).match(/#[0-9a-fA-F]{6}/g);
  if (hexMatches?.length) {
    if (el('profileCustomColorA')) el('profileCustomColorA').value = hexMatches[0];
    if (hexMatches[1] && el('profileCustomColorB')) el('profileCustomColorB').value = hexMatches[1];
  }
}

function setProfileModalTab(tab = 'create') {
  const isRestore = tab === 'restore';
  el('tabProfileCreateBtn')?.classList.toggle('active', !isRestore);
  el('tabProfileRestoreBtn')?.classList.toggle('active', isRestore);
  el('profileCreatePane')?.classList.toggle('hidden', isRestore);
  el('profileRestorePane')?.classList.toggle('hidden', !isRestore);
  if (isRestore) {
    setTimeout(() => el('profileRestoreIdInput')?.focus(), 40);
  } else {
    setTimeout(() => el('profileNameInput')?.focus(), 40);
  }
}

async function restoreProfileByUniqueId() {
  const uniqueId = el('profileRestoreIdInput')?.value.trim() || '';
  if (!uniqueId) {
    showToast('Enter your Unique ID (e.g. BA-13BA01 or usr_...)');
    el('profileRestoreIdInput')?.focus();
    return;
  }
  try {
    const resp = await fetch('/api/users/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uniqueId }),
    });
    const data = await resp.json();
    let user = resp.ok ? data.user : null;
    if (!user && resp.status === 404 && !data.deleted && data.persistent === false) {
      const localMatch = findKnownProfile(uniqueId);
      if (localMatch) {
        const reResp = await fetch('/api/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(localMatch),
        });
        if (reResp.ok) {
          user = (await reResp.json()).user;
        }
      }
    }
    if (!user) {
      showToast(data.error || 'Account not found for that Unique ID');
      return;
    }
    state.profile = user;
    state.selectedProfileColor = user.avatarColor || '#2563eb';
    state.selectedPointId = null;
    state.selectedPinId = null;
    state.livePosition = null;
    state.lastBrowserFix = null;
    state.keepSelectedPopupOpen = false;
    stopSilentBrowserGps();
    saveActiveTabProfile(user);
    renderProfileChip();
    await state.layoutDesigner?.setScope({
      storageKey: getTrackerLayoutStorageKey(user.id),
      cloudScope: 'tracker',
      cloudUserId: user.id,
      serverLayout: data.userLayout || null,
    });
    el('profileModal')?.classList.add('hidden');
    showToast(`Restored account: ${user.name} (${user.userCode || user.id})`);
    await syncTrackingStateFromServer();
    await loadTimeline(false);
    await tryAutoStartBrowserGps();
    const pts = state.points || [];
    if (pts.length > 0) {
      mapFitBounds(pts.map((p) => [p.lat, p.lng]));
    }
  } catch {
    showToast('Unable to verify Unique ID right now');
  }
}

function setProfileEditingMode(editable) {
  const canEdit = Boolean(editable);
  const pane = el('profileCreatePane');
  if (pane) pane.classList.toggle('is-profile-locked', !canEdit);

  const nameInput = el('profileNameInput');
  const contactInput = el('profileContactInput');
  const colA = el('profileCustomColorA');
  const colB = el('profileCustomColorB');
  const solidBtn = el('btnProfileApplySolid');
  const gradBtn = el('btnProfileApplyGradient');

  if (nameInput) nameInput.disabled = !canEdit;
  if (contactInput) contactInput.disabled = !canEdit;
  if (colA) colA.disabled = !canEdit;
  if (colB) colB.disabled = !canEdit;
  if (solidBtn) solidBtn.disabled = !canEdit;
  if (gradBtn) gradBtn.disabled = !canEdit;
  el('profileColorSwatches')?.querySelectorAll('.color-swatch').forEach((s) => {
    s.disabled = !canEdit;
  });

  const hasSavedProfile = Boolean(state.profile?.id) && !state.creatingNewProfile;
  el('btnEditProfileMode')?.classList.toggle('hidden', !hasSavedProfile || canEdit);
  el('btnSaveProfileModal')?.classList.toggle('hidden', !canEdit);
}

function openProfileModal() {
  state.creatingNewProfile = false;
  setProfileModalTab('create');
  const isLoggedIn = Boolean(state.profile?.id);
  el('profileModalTabs')?.classList.toggle('hidden', isLoggedIn);
  el('newProfileHeroBanner')?.classList.add('hidden');
  el('btnCancelNewProfile')?.classList.add('hidden');
  if (el('profileModalTitle')) {
    el('profileModalTitle').textContent = isLoggedIn ? 'Your Account Profile' : 'Get Started with GeoTimeline';
  }
  if (el('profileModalSubtitle')) {
    el('profileModalSubtitle').textContent = isLoggedIn
      ? 'View or update your profile details and badge color.'
      : 'Create a profile or sign in using your existing Unique ID.';
  }
  if (el('btnSaveProfileModal')) {
    el('btnSaveProfileModal').textContent = isLoggedIn ? 'Save Profile' : 'Create & Launch →';
  }
  el('profileNameInput').value = state.profile?.name || '';
  el('profileContactInput').value = state.profile?.contact || '';
  if (el('profileRestoreIdInput')) el('profileRestoreIdInput').value = '';
  const activeColor = state.profile?.avatarColor || '#2563eb';
  state.selectedProfileColor = activeColor;
  el('profileColorSwatches').querySelectorAll('.color-swatch').forEach((s) => {
    s.classList.toggle('selected', s.getAttribute('data-color') === activeColor);
  });
  updateProfileBadgePreview();
  const idBadge = el('profileIdBadge');
  if (idBadge) {
    if (isLoggedIn) {
      renderStackedIdsBox(idBadge, state.profile);
      idBadge.classList.remove('hidden');
    } else {
      idBadge.innerHTML = '';
      idBadge.classList.add('hidden');
    }
  }
  const newBtn = el('btnSwitchNewProfile');
  if (newBtn) {
    newBtn.classList.toggle('hidden', !isLoggedIn);
  }
  const topCloseBtn = el('btnTopCloseProfileModal');
  if (topCloseBtn) {
    topCloseBtn.classList.toggle('hidden', !isLoggedIn);
  }
  const startEditable = !isLoggedIn;
  setProfileEditingMode(startEditable);
  el('profileModal').classList.remove('hidden');
  if (startEditable) {
    setTimeout(() => el('profileNameInput').focus(), 40);
  }
}

async function saveProfileModal() {
  const name = el('profileNameInput').value.trim().slice(0, 15);
  if (name.length < 3) {
    showToast('Profile name must be at least 3 characters');
    el('profileNameInput').focus();
    return;
  }
  const contact = el('profileContactInput').value.trim();
  const useId = state.creatingNewProfile ? undefined : state.profile?.id;
  const resp = await fetch('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: useId,
      name,
      contact,
      avatarColor: state.selectedProfileColor,
      trackIntervalSec: state.trackerSettings?.trackIntervalSec || 5,
      settings: {
        mapLayer: state.trackerSettings?.mapLayer || el('leafletLayerSelect')?.value || 'google_streets',
        toastsEnabled: state.trackerSettings?.toastsEnabled !== false,
        theme: state.theme,
      },
    }),
  });
  const data = await resp.json();
  if (!resp.ok) {
    showToast(data.error || 'Could not save profile');
    return;
  }
  const isBrandNewUser = state.creatingNewProfile || !state.profile?.id;
  state.creatingNewProfile = false;
  state.profile = data.user;
  saveActiveTabProfile(data.user);
  renderProfileChip();
  el('profileModal').classList.add('hidden');
  showToast(`Profile active: ${data.user.name} (${data.user.userCode || data.user.id})`);
  if (isBrandNewUser) {
    state.livePosition = null;
    state.lastBrowserFix = null;
    stopSilentBrowserGps();
    await state.layoutDesigner?.setScope({
      storageKey: getTrackerLayoutStorageKey(data.user.id),
      cloudScope: 'tracker',
      cloudUserId: data.user.id,
      serverLayout: null,
    });
    await syncTrackingStateFromServer();
    await tryAutoStartBrowserGps();
  } else if (state.trackingActive && state.livePosition) {
    await persistPoint({ ...state.livePosition, source: 'gps' }).catch(() => { });
  }
  await loadTimeline(false);
}

function initPwaSupport() {
  if ('serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let swReloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || swReloaded) return;
      swReloaded = true;
      window.location.reload();
    });
    navigator.serviceWorker.register('/sw.js').then((reg) => reg.update().catch(() => { })).catch(() => { });
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    el('btnInstallApp')?.classList.remove('hidden');
    el('btnTrackerWebInstall')?.classList.remove('hidden');
  });
  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    el('btnTrackerWebInstall')?.classList.add('hidden');
    showToast('GeoTimeline installed as app!');
  });
  el('btnTrackerWebInstall')?.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    const result = await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    el('btnTrackerWebInstall')?.classList.add('hidden');
    el('installHelpModal')?.classList.add('hidden');
    if (result.outcome === 'accepted') {
      showToast('Installing GeoTimeline…');
    }
  });
  el('btnDownloadTrackerApk')?.addEventListener('click', () => {
    showToast('Downloading GeoTimeline.apk… Open the file once complete to install.');
  });
}

async function triggerAppInstall() {
  if (window.GeoTimelineNative) {
    showToast('Running inside GeoTimeline Native App!');
    return;
  }
  el('btnTrackerWebInstall')?.classList.toggle('hidden', !state.deferredInstallPrompt);
  el('installHelpModal').classList.remove('hidden');
}

function openSiteAdminLoginModal() {
  const profileModal = el('profileModal');
  if (profileModal && !profileModal.classList.contains('hidden')) {
    profileModal.classList.add('hidden');
  }
  const modal = el('siteAdminLoginModal');
  if (!modal) return;
  const pwdInput = el('siteAdminPasswordInput');
  const toggleBtn = el('btnToggleSiteAdminPwd');
  if (pwdInput) {
    pwdInput.value = '';
    pwdInput.type = 'password';
  }
  if (toggleBtn) {
    toggleBtn.classList.remove('is-visible');
    toggleBtn.setAttribute('aria-label', 'Show password');
    toggleBtn.setAttribute('title', 'Show password');
  }
  modal.classList.remove('hidden');
  setTimeout(() => el('siteAdminIdInput')?.focus(), 40);
}

async function submitSiteAdminLogin() {
  const id = el('siteAdminIdInput')?.value.trim() || '';
  const password = el('siteAdminPasswordInput')?.value || '';
  const btn = el('btnSubmitSiteAdminLogin');
  if (!id || !password) {
    showToast('Enter both Access ID and Password');
    return;
  }
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Signing in…';
  }
  try {
    const resp = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, password }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Continue';
      }
      showToast(data.error || 'Invalid Access ID or Password');
      if (el('siteAdminPasswordInput')) {
        el('siteAdminPasswordInput').value = '';
        el('siteAdminPasswordInput').focus();
      }
      return;
    }
    sessionStorage.setItem('geotimeline_admin_token', data.token);
    el('siteAdminLoginModal')?.classList.add('hidden');
    showToast('Signed in — opening console…');
    window.location.href = '/admin';
  } catch {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Continue';
    }
    showToast('Unable to reach server for sign in');
  }
}

function initHiddenAdminShortcuts() {
  el('btnProfileAdminA')?.addEventListener('click', openSiteAdminLoginModal);
  el('btnToggleSiteAdminPwd')?.addEventListener('click', () => {
    const input = el('siteAdminPasswordInput');
    const btn = el('btnToggleSiteAdminPwd');
    if (!input || !btn) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.classList.toggle('is-visible', show);
    btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    btn.setAttribute('title', show ? 'Hide password' : 'Show password');
  });
  el('btnCancelSiteAdminLogin')?.addEventListener('click', () => {
    el('siteAdminLoginModal')?.classList.add('hidden');
    if (!state.profile?.id) openProfileModal();
  });
  el('btnSubmitSiteAdminLogin')?.addEventListener('click', submitSiteAdminLogin);
  el('siteAdminIdInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitSiteAdminLogin();
  });
  el('siteAdminPasswordInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitSiteAdminLogin();
  });

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && (e.key === 'A' || e.key === 'a')) {
      e.preventDefault();
      openSiteAdminLoginModal();
    }
  });

  const brand = el('trackerSecretBrand');
  if (brand) {
    let taps = 0;
    let timer = null;
    brand.addEventListener('click', () => {
      taps += 1;
      clearTimeout(timer);
      if (taps >= 5) {
        taps = 0;
        openSiteAdminLoginModal();
        return;
      }
      timer = setTimeout(() => {
        taps = 0;
      }, 1800);
    });
  }
}

function updateLaunchSplash(statusText, pct = 50) {
  const txt = el('splashStatusText');
  const fill = el('splashProgressFill');
  if (txt && statusText) txt.textContent = statusText;
  if (fill) fill.style.width = `${Math.max(12, Math.min(100, pct))}%`;
}

const SPLASH_CITY_STORAGE_KEY = 'geotimeline_last_city_splash';
const SPLASH_NEARBY_CACHE_KEY = 'geotimeline_splash_nearby_cache_v1';

const REGIONAL_SPLASH_CITIES = [
  {
    match: /\baddanki\b/i,
    lat: 15.811,
    lng: 79.973,
    radiusKm: 22,
    stops: ['Addanki', 'Kalavakuru', 'Reddypalem', 'Ongole', 'Medarametla', 'Darsi', 'Podili'],
  },
  {
    match: /\b(ongole|ongle|kalavakuru|reddypalem|reddyplam|medarametla)\b/i,
    lat: 15.5057,
    lng: 80.0499,
    radiusKm: 32,
    stops: ['Ongole', 'Addanki', 'Kalavakuru', 'Reddypalem', 'Medarametla', 'Chimakurthy', 'Kothapatnam'],
  },
  {
    match: /\bnellore\b/i,
    lat: 14.4426,
    lng: 79.9865,
    radiusKm: 35,
    stops: ['Nellore', 'Magunta Layout', 'Stonehousepet', 'Vedayapalem', 'Mypadu Rd', 'Kovur', 'Gudur'],
  },
  {
    match: /\bvijayawada\b/i,
    lat: 16.5062,
    lng: 80.648,
    radiusKm: 32,
    stops: ['Vijayawada', 'Benz Circle', 'MG Road', 'Patamata', 'Gannavaram', 'Bhavanipuram', 'Tadepalli'],
  },
  {
    match: /\bguntur\b/i,
    lat: 16.3067,
    lng: 80.4365,
    radiusKm: 28,
    stops: ['Guntur', 'Brodipet', 'Lakshmipuram', 'Arundelpet', 'Amaravati Rd', 'Mangalagiri', 'Ponnur'],
  },
  {
    match: /\btirupati\b/i,
    lat: 13.6288,
    lng: 79.4192,
    radiusKm: 32,
    stops: ['Tirupati', 'Alipiri', 'Tirumala', 'MR Palli', 'Renigunta', 'Chandragiri', 'Srikalahasti'],
  },
  {
    match: /\b(visakhapatnam|vizag)\b/i,
    lat: 17.6868,
    lng: 83.2185,
    radiusKm: 38,
    stops: ['Vizag', 'RK Beach', 'MVP Colony', 'Madhurawada', 'Gajuwaka', 'Rushikonda', 'Bheemili'],
  },
  {
    match: /\b(warangal|hanamkonda|kazipet)\b/i,
    lat: 17.9689,
    lng: 79.5941,
    radiusKm: 35,
    stops: ['Warangal', 'Hanamkonda', 'Kazipet', 'Subedari', 'Nakkalagutta', 'Hunter Rd', 'Mamnoor'],
  },
  {
    match: /\bkarimnagar\b/i,
    lat: 18.4386,
    lng: 79.1288,
    radiusKm: 30,
    stops: ['Karimnagar', 'Mukarampura', 'Mankammathota', 'Saptagiri Col', 'Algunoor', 'Kothapalli', 'Vavilalapalli'],
  },
  {
    match: /\brajahmundry|rajamahendravaram\b/i,
    lat: 17.0005,
    lng: 81.804,
    radiusKm: 30,
    stops: ['Rajahmundry', 'Danavaipeta', 'Tilak Rd', 'Kambala Cheruvu', 'Morampudi', 'Diwancheruvu', 'Dowleswaram'],
  },
  {
    match: /\bkakinada\b/i,
    lat: 16.9891,
    lng: 82.2475,
    radiusKm: 30,
    stops: ['Kakinada', 'Sarpavaram', 'Bhanugudi', 'Suryarao Peta', 'Jagannaickpur', 'Vakalapudi', 'Samalkot'],
  },
  {
    match: /\bkurnool\b/i,
    lat: 15.8281,
    lng: 78.0373,
    radiusKm: 30,
    stops: ['Kurnool', 'C Camp', 'Budhwarpet', 'Kallur', 'Nandyal Rd', 'Orvakal', 'Joharapuram'],
  },
  {
    match: /\bnizamabad\b/i,
    lat: 18.6725,
    lng: 78.0941,
    radiusKm: 28,
    stops: ['Nizamabad', 'Vinayak Nagar', 'Subhash Nagar', 'Khaleelwadi', 'Dichpally', 'Armoor Rd', 'Bodhan Rd'],
  },
  {
    match: /\bkadapa\b/i,
    lat: 14.4673,
    lng: 78.8242,
    radiusKm: 30,
    stops: ['Kadapa', 'Nagarajupeta', 'RIMS Colony', 'Chinnachowk', 'Mariyapuram', 'Proddatur Rd', 'Kamalapuram'],
  },
  {
    match: /\banantapur\b/i,
    lat: 14.6819,
    lng: 77.6006,
    radiusKm: 30,
    stops: ['Anantapur', 'Saptagiri Cir', 'Kamalanagar', 'Clock Tower', 'Tapovanam', 'Raptadu', 'Gooty Rd'],
  },
  {
    match: /\b(bengaluru|bangalore)\b/i,
    lat: 12.9716,
    lng: 77.5946,
    radiusKm: 42,
    stops: ['Bengaluru', 'Indiranagar', 'Koramangala', 'Whitefield', 'MG Road', 'Electronic City', 'HSR Layout'],
  },
  {
    match: /\bchennai\b/i,
    lat: 13.0827,
    lng: 80.2707,
    radiusKm: 42,
    stops: ['Chennai', 'T. Nagar', 'Anna Nagar', 'Velachery', 'Adyar', 'OMR', 'Guindy'],
  },
  {
    match: /\bmumbai\b/i,
    lat: 19.076,
    lng: 72.8777,
    radiusKm: 42,
    stops: ['Mumbai', 'Bandra', 'Andheri', 'Powai', 'Lower Parel', 'Colaba', 'Worli'],
  },
  {
    match: /\bpune\b/i,
    lat: 18.5204,
    lng: 73.8567,
    radiusKm: 38,
    stops: ['Pune', 'Koregaon Park', 'Hinjewadi', 'Kothrud', 'Viman Nagar', 'Baner', 'Shivajinagar'],
  },
  {
    match: /\b(new delhi|delhi|noida|gurgaon|gurugram)\b/i,
    lat: 28.6139,
    lng: 77.209,
    radiusKm: 45,
    stops: ['New Delhi', 'Connaught Pl', 'Hauz Khas', 'CyberHub', 'Dwarka', 'Saket', 'Vasant Kunj'],
  },
  {
    match: /\b(kolkata|calcutta)\b/i,
    lat: 22.5726,
    lng: 88.3639,
    radiusKm: 40,
    stops: ['Kolkata', 'Park Street', 'Salt Lake', 'New Town', 'Ballygunge', 'Howrah', 'Alipore'],
  },
  {
    match: /\bahmedabad\b/i,
    lat: 23.0225,
    lng: 72.5714,
    radiusKm: 36,
    stops: ['Ahmedabad', 'SG Highway', 'Navrangpura', 'Satellite', 'Bodakdev', 'Maninagar', 'Prahlad Nagar'],
  },
  {
    match: /\bjaipur\b/i,
    lat: 26.9124,
    lng: 75.7873,
    radiusKm: 36,
    stops: ['Jaipur', 'Malviya Nagar', 'Vaishali Nagar', 'C-Scheme', 'MI Road', 'Mansarovar', 'Amer Rd'],
  },
  {
    match: /\blucknow\b/i,
    lat: 26.8467,
    lng: 80.9462,
    radiusKm: 36,
    stops: ['Lucknow', 'Gomti Nagar', 'Hazratganj', 'Indira Nagar', 'Aliganj', 'Alambagh', 'Aminabad'],
  },
  {
    match: /\b(kochi|cochin|ernakulam)\b/i,
    lat: 9.9312,
    lng: 76.2673,
    radiusKm: 36,
    stops: ['Kochi', 'Fort Kochi', 'Edappally', 'Kakkanad', 'Marine Drive', 'Vyttila', 'Aluva'],
  },
  {
    match: /\bcoimbatore\b/i,
    lat: 11.0168,
    lng: 76.9558,
    radiusKm: 34,
    stops: ['Coimbatore', 'RS Puram', 'Gandhipuram', 'Peelamedu', 'Race Course', 'Saravanampatti', 'Ukkadam'],
  },
  {
    match: /\bsurat\b/i,
    lat: 21.1702,
    lng: 72.8311,
    radiusKm: 32,
    stops: ['Surat', 'Vesu', 'Adajan', 'Piplod', 'City Light', 'Athwa', 'Varachha'],
  },
  {
    match: /\bnagpur\b/i,
    lat: 21.1458,
    lng: 79.0882,
    radiusKm: 32,
    stops: ['Nagpur', 'Dharampeth', 'Sitabuldi', 'Civil Lines', 'Sadar', 'Wardha Rd', 'Hingna'],
  },
  {
    match: /\bbhopal\b/i,
    lat: 23.2599,
    lng: 77.4126,
    radiusKm: 32,
    stops: ['Bhopal', 'MP Nagar', 'Arera Colony', 'Kolar Rd', 'New Market', 'Bairagarh', 'Habibganj'],
  },
  {
    match: /\bindore\b/i,
    lat: 22.7196,
    lng: 75.8577,
    radiusKm: 32,
    stops: ['Indore', 'Vijay Nagar', 'Palasia', 'Rajwada', 'Bhawarkua', 'Rau', 'Scheme 78'],
  },
  {
    match: /\bchandigarh\b/i,
    lat: 30.7333,
    lng: 76.7794,
    radiusKm: 30,
    stops: ['Chandigarh', 'Sector 17', 'Sector 22', 'Elante', 'Sukhna Lake', 'Mohali', 'Panchkula'],
  },
  {
    match: /\blondon\b/i,
    lat: 51.5074,
    lng: -0.1278,
    radiusKm: 45,
    stops: ['London', 'Westminster', 'Soho', 'Camden', 'Canary Wharf', 'Shoreditch', 'Greenwich'],
  },
  {
    match: /\b(new york|nyc|manhattan|brooklyn)\b/i,
    lat: 40.7128,
    lng: -74.006,
    radiusKm: 45,
    stops: ['New York', 'Midtown', 'SoHo', 'Brooklyn', 'Upper East', 'Chelsea', 'Queens'],
  },
  {
    match: /\bdubai\b/i,
    lat: 25.2048,
    lng: 55.2708,
    radiusKm: 42,
    stops: ['Dubai', 'Downtown', 'Dubai Marina', 'Business Bay', 'Jumeirah', 'Deira', 'DIFC'],
  },
  {
    match: /\bsingapore\b/i,
    lat: 1.3521,
    lng: 103.8198,
    radiusKm: 35,
    stops: ['Singapore', 'Marina Bay', 'Orchard', 'Bugis', 'Sentosa', 'Jurong East', 'Changi'],
  },
  {
    match: /\btokyo\b/i,
    lat: 35.6762,
    lng: 139.6503,
    radiusKm: 45,
    stops: ['Tokyo', 'Shibuya', 'Shinjuku', 'Ginza', 'Roppongi', 'Akihabara', 'Asakusa'],
  },
  {
    match: /\bsydney\b/i,
    lat: -33.8688,
    lng: 151.2093,
    radiusKm: 42,
    stops: ['Sydney', 'CBD', 'Bondi', 'Surry Hills', 'Parramatta', 'Manly', 'Newtown'],
  },
  {
    match: /\b(hyderabad|bachupally|kphp|kukatpally|miyapur|gachibowli|nanakramguda|hitec|madhapur|kondapur)\b/i,
    lat: 17.45,
    lng: 78.38,
    radiusKm: 50,
    stops: ['Bachupally', 'Miyapur', 'KPHP', 'Madhapur', 'HITEC City', 'Kondapur', 'Gachibowli'],
  },
];

const DEFAULT_HYD_STOPS = ['Bachupally', 'Miyapur', 'KPHP', 'Madhapur', 'HITEC City', 'Kondapur', 'Gachibowli'];

function getSplashDistanceKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function cleanSplashLabel(text) {
  return String(text || '')
    .replace(/^ward\s*\d+\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16);
}

function getNearbyCityBucketKey(lat, lng) {
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return '';
  return `${Number(lat).toFixed(2)},${Number(lng).toFixed(2)}`;
}

function getCachedNearbyStops(lat, lng) {
  const bucket = getNearbyCityBucketKey(lat, lng);
  if (!bucket) return null;
  try {
    const map = JSON.parse(localStorage.getItem(SPLASH_NEARBY_CACHE_KEY) || '{}');
    const entry = map[bucket];
    if (Array.isArray(entry?.stops) && entry.stops.length >= 4) {
      return entry.stops;
    }
  } catch {
    // Ignore storage read failure
  }
  return null;
}

function saveCachedNearbyStops(lat, lng, stops) {
  const bucket = getNearbyCityBucketKey(lat, lng);
  if (!bucket || !Array.isArray(stops) || stops.length < 4) return;
  try {
    const map = JSON.parse(localStorage.getItem(SPLASH_NEARBY_CACHE_KEY) || '{}');
    map[bucket] = { stops: stops.slice(0, 7), updatedAt: Date.now() };
    const keys = Object.keys(map);
    if (keys.length > 24) {
      keys.sort((a, b) => (map[a]?.updatedAt || 0) - (map[b]?.updatedAt || 0));
      for (const oldKey of keys.slice(0, keys.length - 24)) {
        delete map[oldKey];
      }
    }
    localStorage.setItem(SPLASH_NEARBY_CACHE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

function orderCandidatesAsPath(rawCandidates, anchorLat, anchorLng, anchorName = '') {
  const unique = [];
  const seen = new Set();
  for (const item of rawCandidates || []) {
    const name = cleanSplashLabel(item?.name);
    if (!name || /^\d+$/.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    if (!Number.isFinite(Number(item?.lat)) || !Number.isFinite(Number(item?.lng))) continue;
    seen.add(key);
    unique.push({ name, lat: Number(item.lat), lng: Number(item.lng) });
  }

  const cleanAnchor = cleanSplashLabel(anchorName);
  if (cleanAnchor && Number.isFinite(Number(anchorLat)) && Number.isFinite(Number(anchorLng))) {
    if (!seen.has(cleanAnchor.toLowerCase())) {
      unique.unshift({ name: cleanAnchor, lat: Number(anchorLat), lng: Number(anchorLng) });
    }
  }

  if (unique.length <= 2) return unique.map((u) => u.name);

  // Focus on closest ~12 nearby areas so corridor stays tight within the user's region
  let pool = unique;
  if (Number.isFinite(Number(anchorLat)) && Number.isFinite(Number(anchorLng)) && unique.length > 10) {
    pool = [...unique]
      .sort((a, b) => getSplashDistanceKm(anchorLat, anchorLng, a.lat, a.lng) - getSplashDistanceKm(anchorLat, anchorLng, b.lat, b.lng))
      .slice(0, 12);
  }

  // Pick main corridor axis (furthest pair A <-> B), starting from North-West-most end
  let bestA = 0;
  let bestB = 1;
  let maxDist = -1;
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const d = getSplashDistanceKm(pool[i].lat, pool[i].lng, pool[j].lat, pool[j].lng);
      if (d > maxDist) {
        maxDist = d;
        bestA = i;
        bestB = j;
      }
    }
  }
  const nwScoreA = pool[bestA].lat - pool[bestA].lng * 0.4;
  const nwScoreB = pool[bestB].lat - pool[bestB].lng * 0.4;
  const startNode = nwScoreA >= nwScoreB ? pool[bestA] : pool[bestB];
  const endNode = nwScoreA >= nwScoreB ? pool[bestB] : pool[bestA];

  // Build open corridor path of up to 7 adjacent stops between startNode and endNode
  const remaining = pool.filter((p) => p !== startNode && p !== endNode);
  const path = [startNode];
  const targetCount = Math.min(7, pool.length);

  while (path.length < targetCount - 1 && remaining.length > 0) {
    const curr = path[path.length - 1];
    let bestIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const stepDist = getSplashDistanceKm(curr.lat, curr.lng, cand.lat, cand.lng);
      const toEndDist = getSplashDistanceKm(cand.lat, cand.lng, endNode.lat, endNode.lng);
      const detour = stepDist + toEndDist * 0.25;
      if (detour < bestScore) {
        bestScore = detour;
        bestIdx = i;
      }
    }
    path.push(remaining.splice(bestIdx, 1)[0]);
  }
  if (path.length < targetCount) path.push(endNode);

  // If user's current area exists in pool but didn't land in the top 7, insert at best corridor slot
  if (cleanAnchor) {
    const hasAnchor = path.some((p) => p.name.toLowerCase() === cleanAnchor.toLowerCase());
    const anchorObj = pool.find((p) => p.name.toLowerCase() === cleanAnchor.toLowerCase());
    if (!hasAnchor && anchorObj && path.length >= 3) {
      let bestInsert = 1;
      let minAdded = Infinity;
      for (let i = 0; i < path.length - 1; i++) {
        const added =
          getSplashDistanceKm(path[i].lat, path[i].lng, anchorObj.lat, anchorObj.lng) +
          getSplashDistanceKm(anchorObj.lat, anchorObj.lng, path[i + 1].lat, path[i + 1].lng) -
          getSplashDistanceKm(path[i].lat, path[i].lng, path[i + 1].lat, path[i + 1].lng);
        if (added < minAdded) {
          minAdded = added;
          bestInsert = i + 1;
        }
      }
      path.splice(bestInsert, 0, anchorObj);
      if (path.length > 7) {
        // Trim an outer intermediate neighbor furthest from anchor without breaking ends
        path.splice(bestInsert > 3 ? 1 : path.length - 2, 1);
      }
    }
  }

  // Light 2-opt uncrossing on open chain
  let improved = true;
  let guard = 0;
  while (improved && guard < 12) {
    improved = false;
    guard += 1;
    for (let i = 0; i < path.length - 2; i++) {
      for (let j = i + 2; j < path.length - 1; j++) {
        const before =
          getSplashDistanceKm(path[i].lat, path[i].lng, path[i + 1].lat, path[i + 1].lng) +
          getSplashDistanceKm(path[j].lat, path[j].lng, path[j + 1].lat, path[j + 1].lng);
        const after =
          getSplashDistanceKm(path[i].lat, path[i].lng, path[j].lat, path[j].lng) +
          getSplashDistanceKm(path[i + 1].lat, path[i + 1].lng, path[j + 1].lat, path[j + 1].lng);
        if (after + 0.05 < before) {
          const rev = path.slice(i + 1, j + 1).reverse();
          path.splice(i + 1, j - i, ...rev);
          improved = true;
        }
      }
    }
  }

  return path.map((p) => p.name);
}

function extractStopsFromTimeline(lat, lng) {
  const stops = [];
  const sourceItems = [...(state.chronologicalPoints || []), ...(state.pins || [])];
  for (const item of sourceItems) {
    if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && Number.isFinite(Number(item.lat)) && Number.isFinite(Number(item.lng))) {
      if (getSplashDistanceKm(Number(lat), Number(lng), Number(item.lat), Number(item.lng)) > 60) continue;
    }
    const raw = item.name || item.address || '';
    for (const part of String(raw).split(',')) {
      const cleaned = cleanSplashLabel(part);
      if (!cleaned || /^\d+$/.test(cleaned) || /^(india|usa|uk|telangana|andhra pradesh|karnataka|maharashtra|tamil nadu)$/i.test(cleaned)) continue;
      if (!stops.some((x) => x.toLowerCase() === cleaned.toLowerCase())) {
        stops.push(cleaned);
        if (stops.length >= 7) return stops;
      }
    }
  }
  return stops;
}

const splashNearbyInflight = new Set();

async function fetchOverpassPlacesRadius(numLat, numLng, radiusMeters) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3800);
  try {
    const overpassQuery = `[out:json][timeout:4];node(around:${radiusMeters},${numLat.toFixed(4)},${numLng.toFixed(4)})["place"~"suburb|neighbourhood|quarter|city_district|town|village|locality|hamlet"]["name"];out body 28;`;
    const resp = await fetch(`https://overpass-api.de/api/interpreter?data=${encodeURIComponent(overpassQuery)}`, {
      signal: controller.signal,
    });
    if (!resp.ok) return [];
    const data = await resp.json();
    return (Array.isArray(data?.elements) ? data.elements : [])
      .filter((n) => n?.tags?.name && Number.isFinite(n.lat) && Number.isFinite(n.lon))
      .map((n) => ({ name: n.tags.name, lat: n.lat, lng: n.lon }));
  } finally {
    clearTimeout(timer);
  }
}

async function discoverNearbyCityStops(lat, lng, address = '') {
  const numLat = Number(lat);
  const numLng = Number(lng);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLng)) return null;
  const bucket = getNearbyCityBucketKey(numLat, numLng);
  const cached = getCachedNearbyStops(numLat, numLng);
  if (cached) return cached;
  if (splashNearbyInflight.has(bucket)) return null;
  splashNearbyInflight.add(bucket);

  try {
    let candidates = await fetchOverpassPlacesRadius(numLat, numLng, 22000);
    if (candidates.length < 7) {
      const wider = await fetchOverpassPlacesRadius(numLat, numLng, 48000);
      candidates = [...candidates, ...wider];
    }

    // Photon fallback if Overpass is rate-limited/empty
    if (candidates.length < 5) {
      try {
        const pResp = await fetch(`https://photon.komoot.io/reverse?lat=${numLat}&lon=${numLng}&radius=25&limit=18`);
        if (pResp.ok) {
          const pData = await pResp.json();
          for (const feat of (pData?.features || [])) {
            const p = feat?.properties || {};
            const coords = feat?.geometry?.coordinates || [];
            const lbl = p.district || p.suburb || p.locality || p.city || p.town || p.village || p.name;
            if (lbl && Number.isFinite(coords[1]) && Number.isFinite(coords[0])) {
              candidates.push({ name: lbl, lat: coords[1], lng: coords[0] });
            }
          }
        }
      } catch {
        // Non-fatal fallback
      }
    }

    const firstAddrPart = cleanSplashLabel(String(address || '').split(',')[0]);
    const ordered = orderCandidatesAsPath(candidates, numLat, numLng, firstAddrPart);
    if (ordered.length >= 4) {
      saveCachedNearbyStops(numLat, numLng, ordered);
      applySplashCityStops(ordered, firstAddrPart);
      return ordered;
    }
  } catch {
    // Non-fatal network/timeout fallback
  } finally {
    splashNearbyInflight.delete(bucket);
  }
  return null;
}

function resolveCityStopsList(lat, lng, address) {
  const addrStr = String(address || '').trim();
  const cachedNearby = getCachedNearbyStops(lat, lng);
  if (cachedNearby) return cachedNearby;

  if (addrStr) {
    for (const region of REGIONAL_SPLASH_CITIES) {
      if (region.match.test(addrStr)) {
        const firstPart = cleanSplashLabel(addrStr.split(',')[0]);
        if (firstPart) {
          const hitIdx = region.stops.findIndex((s) => s.toLowerCase().includes(firstPart.toLowerCase()));
          if (hitIdx !== -1) {
            // Preserve true geographic corridor order without jumping end -> start
            return [...region.stops];
          }
          // Insert user's real area in the middle of the corridor rather than creating fake North/South names
          const copy = [...region.stops];
          copy.splice(Math.min(3, copy.length), 0, firstPart);
          return copy.slice(0, 7);
        }
        return region.stops;
      }
    }
  }

  if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
    for (const region of REGIONAL_SPLASH_CITIES) {
      if (getSplashDistanceKm(Number(lat), Number(lng), region.lat, region.lng) <= region.radiusKm) {
        return region.stops;
      }
    }
  }

  const timelineLocal = extractStopsFromTimeline(lat, lng);
  if (timelineLocal.length >= 4) {
    return timelineLocal;
  }

  if (addrStr) {
    const parts = addrStr
      .split(',')
      .map((s) => cleanSplashLabel(s))
      .filter((s) => s && !/^\d+$/.test(s) && !/^(india|telangana|andhra pradesh|karnataka|maharashtra|tamil nadu)$/i.test(s));
    const unique = [];
    for (const p of [...parts, ...timelineLocal]) {
      if (p && !unique.some((x) => x.toLowerCase() === p.toLowerCase())) unique.push(p);
    }
    if (unique.length > 0) return unique;
  }

  if (timelineLocal.length > 0) return timelineLocal;
  return DEFAULT_HYD_STOPS;
}

function getSplashCityStorageKey(userId = state.profile?.id || '') {
  return userId ? `${SPLASH_CITY_STORAGE_KEY}_${userId}` : '';
}

function rememberSplashCityContext(lat, lng, address) {
  if (!state.profile?.id || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return;
  const key = getSplashCityStorageKey(state.profile.id);
  if (!key) return;
  try {
    const prev = JSON.parse(localStorage.getItem(key) || '{}');
    const next = {
      lat: Number(lat),
      lng: Number(lng),
      address: String(address || prev.address || '').trim(),
      updatedAt: Date.now(),
    };
    localStorage.setItem(key, JSON.stringify(next));
    const currentArea = cleanSplashLabel(next.address.split(',')[0]);
    applySplashCityStops(resolveCityStopsList(next.lat, next.lng, next.address), currentArea);
    const isMatchedRegional = REGIONAL_SPLASH_CITIES.some(
      (r) => (next.address && r.match.test(next.address)) || getSplashDistanceKm(next.lat, next.lng, r.lat, r.lng) <= r.radiusKm
    );
    if (!isMatchedRegional && !getCachedNearbyStops(next.lat, next.lng)) {
      discoverNearbyCityStops(next.lat, next.lng, next.address);
    }
  } catch {
    // Ignore storage error
  }
}

let activeSplashStops = [...DEFAULT_HYD_STOPS];
let splashRouteLoopTimer = null;

function applySplashCityStops(stopsList, currentAreaHint = '') {
  if (!Array.isArray(stopsList) || stopsList.length === 0) return;
  const full = [];
  for (let i = 0; i < 7; i++) {
    full.push(stopsList[i % stopsList.length]);
  }
  activeSplashStops = full;
  const hintLower = cleanSplashLabel(currentAreaHint).toLowerCase();
  for (let i = 0; i < 7; i++) {
    const node = el(`ambSpot${i + 1}`);
    const spotEl = node?.closest('.ambient-spot');
    if (node) node.textContent = full[i];
    if (spotEl) {
      const isCurrent = hintLower && full[i].toLowerCase() === hintLower;
      spotEl.classList.toggle('is-current-stop', Boolean(isCurrent));
    }
  }
  if (el('splashLeftCityTag')) {
    const badgeName = currentAreaHint || full[0];
    el('splashLeftCityTag').textContent = `${badgeName.slice(0, 11).toUpperCase()} • LIVE`;
  }
}

function startSplashRouteShowcaseLoop(forcedCityQuery = '') {
  let initStops = DEFAULT_HYD_STOPS;
  let currentArea = '';
  if (forcedCityQuery) {
    currentArea = cleanSplashLabel(forcedCityQuery);
    initStops = resolveCityStopsList(NaN, NaN, forcedCityQuery);
  } else if (state.profile?.id) {
    try {
      const key = getSplashCityStorageKey(state.profile.id);
      const savedCity = key ? JSON.parse(localStorage.getItem(key) || 'null') : null;
      if (savedCity && (savedCity.address || Number.isFinite(Number(savedCity.lat)))) {
        currentArea = cleanSplashLabel(String(savedCity.address || '').split(',')[0]);
        initStops = resolveCityStopsList(savedCity.lat, savedCity.lng, savedCity.address);
        if (Number.isFinite(Number(savedCity.lat)) && !getCachedNearbyStops(savedCity.lat, savedCity.lng)) {
          const isKnown = REGIONAL_SPLASH_CITIES.some(
            (r) => (savedCity.address && r.match.test(savedCity.address)) || getSplashDistanceKm(savedCity.lat, savedCity.lng, r.lat, r.lng) <= r.radiusKm
          );
          if (!isKnown) discoverNearbyCityStops(savedCity.lat, savedCity.lng, savedCity.address);
        }
      } else if (state.points?.length) {
        const latest = state.points[0];
        currentArea = cleanSplashLabel(String(latest.address || '').split(',')[0]);
        initStops = resolveCityStopsList(latest.lat, latest.lng, latest.address);
        if (Number.isFinite(Number(latest.lat))) {
          discoverNearbyCityStops(latest.lat, latest.lng, latest.address);
        }
      }
    } catch {
      initStops = DEFAULT_HYD_STOPS;
    }
  }
  applySplashCityStops(initStops, currentArea);
}

function dismissLaunchSplash() {
  if (splashRouteLoopTimer) {
    clearInterval(splashRouteLoopTimer);
    splashRouteLoopTimer = null;
  }
  const splash = el('appLaunchSplash');
  if (!splash || splash.classList.contains('hidden') || splash.classList.contains('is-leaving')) return;
  splash.classList.add('is-leaving');
  setTimeout(() => {
    splash.classList.add('hidden');
  }, 460);
}

// ---------------- Boot ----------------

(async function boot() {
  const splashStartedAt = Date.now();
  const urlParams = new URLSearchParams(window.location.search || '');
  const isSplashPreview = urlParams.get('splash') === 'preview' || urlParams.get('previewSplash') === '1';
  const forcedPreviewCity = urlParams.get('city') || '';
  loadProfileFromStorage();
  startSplashRouteShowcaseLoop(forcedPreviewCity);
  el('btnSkipLaunchSplash')?.addEventListener('click', dismissLaunchSplash);
  const skipRevealTimer = setTimeout(() => {
    el('btnSkipLaunchSplash')?.classList.add('is-visible');
  }, isSplashPreview ? 900 : 1400);
  const safetyDismissTimer = isSplashPreview ? 0 : setTimeout(dismissLaunchSplash, 5500);

  if (isSplashPreview) {
    updateLaunchSplash('Finding live GPS location & syncing timeline…', 45);
    setTimeout(() => updateLaunchSplash('Location & timeline ready!', 100), 1800);
    return;
  }

  window.addEventListener('pageshow', (e) => {
    const raw = sessionStorage.getItem(PROFILE_STORAGE_KEY) || localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw || e.persisted && !raw) {
      window.location.replace('/');
    }
  });
  if (!state.profile?.id || !state.profile?.name) {
    // New or logged-out user -> show the onboarding Landing Page
    const path = window.location.pathname || '/';
    if (path !== '/' && path !== '/index.html') {
      clearTimeout(skipRevealTimer);
      clearTimeout(safetyDismissTimer);
      window.location.replace('/');
      return;
    }
  }

  updateLaunchSplash('Connecting account & engine…', 28);
  initPwaSupport();
  initHiddenAdminShortcuts();
  bindEvents();

  // Instant optimistic hydration from localStorage cache so coordinates render cleanly underneath splash
  if (state.profile?.id) {
    const cachedPts = getUserCacheJson('geotimeline_cache_points', state.profile.id, []);
    const cachedPins = getUserCacheJson('geotimeline_cache_pins', state.profile.id, []);
    if (cachedPts.length > 0 || cachedPins.length > 0) {
      const filtered = state.activeDate === 'all'
        ? cachedPts
        : cachedPts.filter((p) => getLocalDateStr(p.timestamp) === state.activeDate);
      state.points = filtered;
      state.chronologicalPoints = [...filtered].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
      state.pins = cachedPins;
      renderSummary();
      renderPinsList();
      renderTimelineFeed();
      if (cachedPts.length > 0 && state.profile?.id && !localStorage.getItem(getSplashCityStorageKey(state.profile.id))) {
        const latestCached = cachedPts[0];
        applySplashCityStops(resolveCityStopsList(latestCached.lat, latestCached.lng, latestCached.address));
      }
    }
  }

  const verifyUserPromise = fetch(`/api/users/${encodeURIComponent(state.profile.id)}`)
    .then(async (verifyResp) => {
      if (verifyResp.status === 404) {
        const errData = await verifyResp.json().catch(() => ({}));
        if (errData.deleted === true || errData.persistent === true) {
          handleDeletedUserRedirect();
          return false;
        }
        await rehydrateUserToContainer();
      } else if (verifyResp.ok) {
        const verifyData = await verifyResp.json();
        if (verifyData.user) {
          state.profile = verifyData.user;
          saveActiveTabProfile(verifyData.user);
          renderProfileChip();
          if (verifyData.userLayout) {
            state.layoutDesigner?.applyCloudSnapshot(verifyData.userLayout);
          }
        }
      }
      return true;
    })
    .catch(() => true);

  if (state.trackerSettings?.mapLayer && el('leafletLayerSelect')) {
    el('leafletLayerSelect').value = state.trackerSettings.mapLayer;
  }
  updateLaunchSplash('Preparing live map & syncing account…', 55);
  const timelineKickoff = loadTimeline(false);
  const trackingKickoff = syncTrackingStateFromServer();
  const gpsKickoff = tryAutoStartBrowserGps();
  const [, ok] = await Promise.all([initMap(), verifyUserPromise]);
  if (ok === false) {
    clearTimeout(skipRevealTimer);
    clearTimeout(safetyDismissTimer);
    return;
  }

  updateLaunchSplash('Finding live GPS location & timeline…', 80);
  await Promise.allSettled([
    trackingKickoff,
    gpsKickoff,
    timelineKickoff,
  ]);
  if (!state.livePosition) await syncServerLatestFix();

  updateLaunchSplash('Location & timeline ready!', 100);
  const elapsed = Date.now() - splashStartedAt;
  const remainingIntroMs = Math.max(0, 1200 - elapsed);
  setTimeout(() => {
    clearTimeout(skipRevealTimer);
    clearTimeout(safetyDismissTimer);
    dismissLaunchSplash();
  }, remainingIntroMs);

  restartTrackerPollTimer();

  let focusSyncAt = 0;
  const quickCatchup = () => {
    const now = Date.now();
    if (now - focusSyncAt < 900) return;
    focusSyncAt = now;
    if (isNativeAndroidApp()) checkNativeLocationStateAndGate();
    syncTrackingStateFromServer();
    loadTimeline(true);
  };
  window.addEventListener('focus', quickCatchup);
  window.addEventListener('online', quickCatchup);

  initBackgroundResilience({
    getLatestPoint: () =>
      state.trackingActive && state.livePosition && state.profile?.id
        ? {
          ...state.livePosition,
          source: 'gps',
          userId: state.profile.id,
          userName: state.profile.name || '',
        }
        : null,
    onResumeTick: () => {
      syncTrackingStateFromServer();
      if (isNativeAndroidApp() && !checkNativeLocationStateAndGate()) {
        return;
      }
      if (state.trackingActive && state.locationPermissionState === 'granted') {
        captureImmediateGpsFix({ centerMap: false, forceAdopt: true, enforceGateOnDeny: true });
      } else {
        tryAutoStartBrowserGps();
      }
      syncServerLatestFix();
      loadTimeline(false).catch(() => { });
    },
  });
})();
