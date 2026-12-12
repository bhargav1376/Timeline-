/* global L, google */
import { queuePendingPoint, initBackgroundResilience } from './bg-tracker.js';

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
  openSelectedPopupOnce: false,
  fullViewMode: null,
  theme: 'dark',
  watchId: null,
  browserGpsActive: false,
  lastBrowserFix: null,
  livePosition: null,
  hasCenteredInitially: false,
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
};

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

function showToast(msg) {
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

function showConfirmPop(msg) {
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
    hideToast();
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

async function lookupElevation(lat, lng) {
  const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
  if (state.elevationCache.has(key)) return state.elevationCache.get(key);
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

  state.map = L.map('map', { zoomControl: true, attributionControl: false }).setView([17.4259, 78.3264], 16);
  state.tileLayer = L.tileLayer(provider.url, {
    maxZoom: 20,
    subdomains: provider.subdomains,
    attribution: provider.attribution,
  }).addTo(state.map);

  state.routeLayerGroup = L.layerGroup().addTo(state.map);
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
      state.liveMarker.on('click', () => {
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
      if (isSelectedPin && state.openSelectedPopupOnce) {
        state.openSelectedPopupOnce = false;
        const info = new google.maps.InfoWindow({
          content: `<div style="color:#0f172a;font-size:12px;"><strong>${iconEmoji} ${escapeHtml(pin.name)}</strong><br/>${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}<br/><a href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a></div>`,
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
        if (state.openSelectedPopupOnce) {
          state.openSelectedPopupOnce = false;
          const info = new google.maps.InfoWindow({
            content: `<div style="color:#0f172a;font-size:12px;"><strong>📍 Selected Fix • ${formatTime(pt.timestamp)}</strong><br/>${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}${pt.address ? `<br/>${escapeHtml(pt.address)}` : ''}<br/><a href="${googleMapsUrl(pt.lat, pt.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a></div>`,
          });
          info.open(state.map, state.selectedMarker);
          state.googleOverlays.push(info);
        }
      }
    }
    return;
  }

  if (state.mapMode === 'leaflet' && state.map) {
    state.routeLayerGroup.clearLayers();
    if (state.selectedMarker) {
      state.map.removeLayer(state.selectedMarker);
      state.selectedMarker = null;
    }

    // Tracked route polyline (read-only visual of real lat/lng points)
    if (pathPoints.length > 1) {
      L.polyline(
        pathPoints.map((p) => [p.lat, p.lng]),
        { color: '#2563eb', weight: 4, opacity: 0.85 }
      ).addTo(state.routeLayerGroup);
    }

    // Subtle breadcrumb dots for tracked coordinate changes
    for (const pt of pathPoints) {
      const isSelected = state.selectedPointId === pt.id;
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
      dot.on('click', () => selectTimelinePoint(pt.id));
    }

    // Unique Animated Drop-Pin for Selected Tracked Fix
    if (state.selectedPointId) {
      const pt = state.points.find((p) => p.id === state.selectedPointId);
      if (pt) {
        const pinIcon = L.divIcon({
          className: '',
          html: '<div class="selected-spot-pin"><span class="selected-spot-pulse"></span><span class="selected-spot-teardrop"></span></div>',
          iconSize: [36, 44],
          iconAnchor: [18, 34],
          popupAnchor: [0, -32],
        });
        state.selectedMarker = L.marker([pt.lat, pt.lng], {
          icon: pinIcon,
          zIndexOffset: 1250,
        }).addTo(state.map);

        state.selectedMarker.bindPopup(
          `<div style="font-size:12px;line-height:1.45;">
            <strong>📍 Selected Fix • ${formatTime(pt.timestamp)}</strong><br/>
            <code>${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}</code>
            ${pt.address ? `<br/><span>${escapeHtml(pt.address)}</span>` : ''}
            <br/><a href="${googleMapsUrl(pt.lat, pt.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a>
          </div>`
        );
        if (state.openSelectedPopupOnce) {
          state.openSelectedPopupOnce = false;
          state.selectedMarker.openPopup();
        }
      }
    }

    // Named Pinned Locations — click marker opens Google Maps or highlights!
    for (const pin of state.pins) {
      const iconEmoji = CATEGORY_ICONS[pin.category] || '📍';
      const isSelectedPin = state.selectedPinId === pin.id;
      const markerIcon = L.divIcon({
        className: '',
        html: `<div class="visit-pin-badge ${isSelectedPin ? 'is-highlighted' : ''}" style="background:${isSelectedPin ? '#059669' : '#10b981'};">${iconEmoji}</div>`,
        iconSize: [28, 28],
        iconAnchor: [14, 14],
        popupAnchor: [0, -14],
      });
      const marker = L.marker([pin.lat, pin.lng], {
        icon: markerIcon,
        zIndexOffset: isSelectedPin ? 1200 : 900,
      }).addTo(state.routeLayerGroup);

      marker.bindTooltip(
        `📌 ${escapeHtml(pin.name)} (${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)})`,
        { direction: 'top' }
      );
      marker.bindPopup(
        `<div style="font-size:12px;line-height:1.45;">
          <strong>${iconEmoji} ${escapeHtml(pin.name)}</strong><br/>
          <code>${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}</code><br/>
          <a href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener">Open in Google Maps ↗</a>
        </div>`
      );
      marker.on('click', () => {
        window.open(googleMapsUrl(pin.lat, pin.lng), '_blank', 'noopener');
      });
      if (isSelectedPin && state.openSelectedPopupOnce) {
        state.openSelectedPopupOnce = false;
        marker.openPopup();
      }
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
  el('gpsStatusText').textContent = statusLabel;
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

  // Resolve real Altitude when GPS reports null or 0
  if (pos.altitude !== null && pos.altitude !== undefined && Number(pos.altitude) > 0) {
    el('detailAlt').textContent = `${Number(pos.altitude).toFixed(1)} m`;
  } else {
    const elev = await lookupElevation(pos.lat, pos.lng);
    if (elev !== null) {
      state.livePosition.altitude = elev;
      el('detailAlt').textContent = `${elev.toFixed(1)} m`;
    } else if (pos.altitude !== null && pos.altitude !== undefined) {
      el('detailAlt').textContent = `${Number(pos.altitude).toFixed(1)} m`;
    } else {
      el('detailAlt').textContent = 'Unavailable';
    }
  }

  // Resolve place name silently if missing
  if (pos.address) {
    el('detailAddress').textContent = pos.address;
  } else {
    const addr = await reverseGeocode(pos.lat, pos.lng);
    if (addr) {
      state.livePosition.address = addr;
      el('detailAddress').textContent = addr;
    }
  }
}

async function persistPoint(pointPayload) {
  const payload = {
    ...pointPayload,
    userId: state.profile?.id || pointPayload.userId || '',
    userName: state.profile?.name || pointPayload.userName || '',
  };
  try {
    const resp = await fetch('/api/points', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Failed to save coordinate');
    return data.point;
  } catch (err) {
    await queuePendingPoint(payload);
    return payload;
  }
}

function startSilentBrowserGps() {
  if (!navigator.geolocation || state.browserGpsActive) return;
  state.browserGpsActive = true;
  state.watchId = navigator.geolocation.watchPosition(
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

      await updateLiveHud(pos, 'Live GPS');

      const changed =
        !state.lastBrowserFix ||
        state.lastBrowserFix.lat !== pos.lat ||
        state.lastBrowserFix.lng !== pos.lng;

      if (changed) {
        if (state.livePosition?.altitude) pos.altitude = state.livePosition.altitude;
        if (state.livePosition?.address) pos.address = state.livePosition.address;
        await persistPoint({ ...pos, source: 'gps' });
        state.lastBrowserFix = pos;
        await loadTimeline(false);
      }
    },
    () => {
      // Backend Windows Location tracker keeps running seamlessly
    },
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 }
  );
}

// ---------------- Timeline & Pins Rendering ----------------

async function loadTimeline(silent = false) {
  const dateParam = state.activeDate || 'all';
  const userQuery = state.profile?.id ? `&userId=${encodeURIComponent(state.profile.id)}` : '';
  const resp = await fetch(`/api/timeline?date=${encodeURIComponent(dateParam)}${userQuery}`);
  const data = await resp.json();

  const nextPoints = data.points || [];
  const nextPins = data.pins || [];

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
  state.summary = data.summary || null;

  if (!state.livePosition && state.summary?.latestPoint) {
    await updateLiveHud(state.summary.latestPoint, 'Live Auto-Track');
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
  const resp = await fetch(`/api/pins/${encodeURIComponent(pinId)}`, { method: 'DELETE' });
  if (resp.ok) {
    if (state.selectedPinId === pinId) state.selectedPinId = null;
    await loadTimeline(false);
    showToast('Pinned location deleted');
  }
}

async function deleteTimelinePoint(pointId) {
  const resp = await fetch(`/api/points/${encodeURIComponent(pointId)}`, { method: 'DELETE' });
  if (resp.ok) {
    if (state.selectedPointId === pointId) state.selectedPointId = null;
    await loadTimeline(false);
    showToast('Coordinate removed from timeline');
  }
}

async function clearTimelineDay() {
  const label = state.activeDate === 'all' ? 'ALL recorded timeline points' : `all timeline points for ${state.activeDate}`;
  const confirmed = await showConfirmPop(`Delete ${label}? (Your Pinned Locations will be kept.)`);
  if (!confirmed) return;
  const userQuery = state.profile?.id ? `&userId=${encodeURIComponent(state.profile.id)}` : '';
  const query = `${state.activeDate === 'all' ? 'all=true' : `date=${encodeURIComponent(state.activeDate)}`}${userQuery}`;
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
      <span class="pin-card-icon">${icon}</span>
      <div style="min-width:0">
        <div class="pin-card-title">${isSelected ? '📌 ' : ''}${escapeHtml(pin.name)}</div>
        <div class="pin-card-coords">${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}</div>
      </div>
    </div>
    <a class="mini-btn" href="${googleMapsUrl(pin.lat, pin.lng)}" target="_blank" rel="noopener" style="text-decoration:none;flex-shrink:0;">Maps ↗</a>
  `;

  card.querySelector('a').addEventListener('click', (e) => e.stopPropagation());
  const activatePin = () => {
    if (fromFullscreen) closeFullViewModal();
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

function renderPinsList() {
  const container = el('pinsList');
  if (state.pins.length === 0) {
    container.innerHTML =
      '<div class="empty-mini">No pinned locations yet. Click <strong>Pin Location</strong> above.</div>';
    return;
  }

  container.innerHTML = '';
  const orderedPins = [...state.pins].sort((a, b) => {
    if (a.id === state.selectedPinId) return -1;
    if (b.id === state.selectedPinId) return 1;
    return 0;
  });
  for (const pin of orderedPins) {
    container.appendChild(createPinRowElement(pin, false));
  }
}

function selectPinnedLocation(pinId) {
  state.selectedPinId = pinId;
  state.selectedPointId = null;
  state.openSelectedPopupOnce = true;
  renderPinsList();
  renderTimelineFeed();
  renderMapOverlays();
  if (el('pinsList')) el('pinsList').scrollTop = 0;

  const pin = state.pins.find((p) => p.id === pinId);
  if (!pin) return;
  mapSetView(pin.lat, pin.lng, 18);
}

function clearSelectedPoint() {
  state.selectedPointId = null;
  renderTimelineFeed();
  renderMapOverlays();
  if (state.fullViewMode) renderFullViewContent();
}

function selectTimelinePoint(pointId) {
  state.selectedPointId = pointId;
  state.selectedPinId = null;
  state.openSelectedPopupOnce = true;
  renderPinsList();
  renderTimelineFeed();
  renderMapOverlays();
  if (el('timelineFeed')) el('timelineFeed').scrollTop = 0;

  const pt = state.points.find((p) => p.id === pointId);
  if (!pt) return;
  mapSetView(pt.lat, pt.lng, 18);
}

function buildSelectedFixBanner(pt) {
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
    if (fromFullscreen) closeFullViewModal();
    selectTimelinePoint(pt.id);
  });

  card.innerHTML = `
    <div class="segment-top">
      <div class="segment-title">${isSelected ? '📌 ' : ''}${idx === 0 ? 'Latest Position' : 'Tracked Fix'}</div>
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

  if (state.selectedPointId) {
    const selectedPt = state.points.find((p) => p.id === state.selectedPointId);
    if (selectedPt) {
      container.appendChild(buildSelectedFixBanner(selectedPt));
    }
  }

  state.points.forEach((pt, idx) => {
    const isLast = idx === state.points.length - 1;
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
    container.appendChild(item);
  });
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
  if (state.selectedPointId) {
    const selectedPt = state.points.find((p) => p.id === state.selectedPointId);
    if (selectedPt) body.appendChild(buildSelectedFixBanner(selectedPt));
  }
  state.points.forEach((pt, idx) => {
    body.appendChild(createTimelineCardElement(pt, idx, true));
  });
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
  el('pinLocationModal').classList.add('hidden');
  await loadTimeline(false);
  showToast(`Pinned "${name}"`);
}

// ---------------- Date, Theme & Export ----------------

function shiftDate(deltaDays) {
  const base = state.activeDate === 'all' ? getTodayDateKey() : state.activeDate;
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(y, m - 1, d + deltaDays);
  const next = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  state.activeDate = next;
  el('datePicker').value = next;
  state.selectedPointId = null;
  loadTimeline(false);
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

function bindEvents() {
  el('datePicker').value = state.activeDate;
  el('datePicker').addEventListener('change', (e) => {
    state.activeDate = e.target.value || getTodayDateKey();
    state.selectedPointId = null;
    loadTimeline(false);
  });
  el('btnPrevDay').addEventListener('click', () => shiftDate(-1));
  el('btnNextDay').addEventListener('click', () => shiftDate(1));
  el('btnAllDays').addEventListener('click', () => {
    state.activeDate = 'all';
    state.selectedPointId = null;
    loadTimeline(false);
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
    if (e.key === 'Escape' && state.fullViewMode) closeFullViewModal();
  });
  el('btnProfile').addEventListener('click', openProfileModal);
  el('btnCancelProfileModal').addEventListener('click', () => {
    el('profileModal').classList.add('hidden');
  });
  el('btnSaveProfileModal').addEventListener('click', saveProfileModal);
  el('profileNameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveProfileModal();
  });
  el('profileColorSwatches').querySelectorAll('.color-swatch').forEach((swatch) => {
    swatch.addEventListener('click', () => {
      el('profileColorSwatches').querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('selected'));
      swatch.classList.add('selected');
      state.selectedProfileColor = swatch.getAttribute('data-color') || '#2563eb';
    });
  });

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

  el('btnExportMenu').addEventListener('click', () => {
    el('exportDropdown').classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.dropdown')) el('exportDropdown').classList.add('hidden');
  });
  el('toastCloseBtn')?.addEventListener('click', hideToast);
  el('toast')?.addEventListener('mouseenter', () => clearTimeout(showToast._t));

  el('exportDropdown').querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const fmt = btn.getAttribute('data-export');
      el('exportDropdown').classList.add('hidden');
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
  try {
    const resp = await fetch('/api/latest');
    if (!resp.ok) return;
    const data = await resp.json();
    if (data.latest) {
      await updateLiveHud(data.latest, state.browserGpsActive ? 'Live GPS' : 'Live Auto-Track');
    }
  } catch {
    // Ignore transient errors
  }
}

async function exportTimeline(format) {
  const datePart = state.activeDate || 'all';
  const userQuery = state.profile?.id ? `&userId=${encodeURIComponent(state.profile.id)}` : '';
  const url = `/api/export?format=${encodeURIComponent(format)}&date=${encodeURIComponent(datePart)}${userQuery}`;
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('Export failed');
    const blob = await resp.blob();
    const ext = format === 'geojson' ? 'geojson' : format === 'gpx' ? 'gpx' : 'json';
    const filename = `timeline-${datePart}.${ext}`;
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
    showToast(`Exported ${filename}`);
  } catch (err) {
    showToast(err.message || 'Export failed');
  }
}

async function tryAutoStartBrowserGps() {
  if (!navigator.geolocation) return;
  if (state.profile?.id) {
    startSilentBrowserGps();
    return;
  }
  if (!navigator.permissions) return;
  try {
    const perm = await navigator.permissions.query({ name: 'geolocation' });
    if (perm.state === 'granted') {
      startSilentBrowserGps();
    }
  } catch {
    // Permissions API unavailable
  }
}

const PROFILE_STORAGE_KEY = 'geotimeline_profile';

function renderProfileChip() {
  const dot = el('profileAvatarDot');
  const label = el('profileNameChip');
  if (!dot || !label) return;
  if (state.profile?.name) {
    dot.textContent = state.profile.name.trim()[0].toUpperCase();
    dot.style.background = state.profile.avatarColor || '#2563eb';
    label.textContent = state.profile.name;
  } else {
    dot.textContent = '?';
    dot.style.background = '#64748b';
    label.textContent = 'Set Profile';
  }
}

function loadProfileFromStorage() {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.id && parsed.name) {
        state.profile = parsed;
        state.selectedProfileColor = parsed.avatarColor || '#2563eb';
      }
    }
  } catch {
    // Ignore storage errors
  }
  renderProfileChip();
}

function openProfileModal() {
  el('profileNameInput').value = state.profile?.name || '';
  el('profileContactInput').value = state.profile?.contact || '';
  const activeColor = state.profile?.avatarColor || '#2563eb';
  state.selectedProfileColor = activeColor;
  el('profileColorSwatches').querySelectorAll('.color-swatch').forEach((s) => {
    s.classList.toggle('selected', s.getAttribute('data-color') === activeColor);
  });
  const cancelBtn = el('btnCancelProfileModal');
  if (cancelBtn) {
    cancelBtn.classList.toggle('hidden', !state.profile?.id);
  }
  el('profileModal').classList.remove('hidden');
  setTimeout(() => el('profileNameInput').focus(), 40);
}

async function saveProfileModal() {
  const name = el('profileNameInput').value.trim();
  if (name.length < 3) {
    showToast('Profile name must be at least 3 characters');
    el('profileNameInput').focus();
    return;
  }
  const contact = el('profileContactInput').value.trim();
  const resp = await fetch('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: state.profile?.id,
      name,
      contact,
      avatarColor: state.selectedProfileColor,
    }),
  });
  const data = await resp.json();
  if (!resp.ok) {
    showToast(data.error || 'Could not save profile');
    return;
  }
  state.profile = data.user;
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(data.user));
  } catch {
    // Ignore storage error
  }
  renderProfileChip();
  el('profileModal').classList.add('hidden');
  showToast(`Profile active: ${data.user.name}`);
  if (state.livePosition) {
    await persistPoint({ ...state.livePosition, source: 'gps' }).catch(() => {});
  }
  await loadTimeline(false);
}

function initPwaSupport() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    el('btnInstallApp')?.classList.remove('hidden');
  });
  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    showToast('GeoTimeline installed as app!');
  });
}

async function triggerAppInstall() {
  if (state.deferredInstallPrompt) {
    state.deferredInstallPrompt.prompt();
    const result = await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    if (result.outcome === 'accepted') {
      showToast('Installing GeoTimeline…');
    }
    return;
  }
  el('installHelpModal').classList.remove('hidden');
}

function openSiteAdminLoginModal() {
  const profileModal = el('profileModal');
  if (profileModal && !profileModal.classList.contains('hidden')) {
    profileModal.classList.add('hidden');
  }
  const modal = el('siteAdminLoginModal');
  if (!modal) return;
  if (el('siteAdminPasswordInput')) el('siteAdminPasswordInput').value = '';
  modal.classList.remove('hidden');
  setTimeout(() => el('siteAdminIdInput')?.focus(), 40);
}

async function submitSiteAdminLogin() {
  const id = el('siteAdminIdInput')?.value.trim() || '';
  const password = el('siteAdminPasswordInput')?.value || '';
  if (!id || !password) {
    showToast('Enter both Access ID and Password');
    return;
  }
  try {
    const resp = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, password }),
    });
    const data = await resp.json();
    if (!resp.ok) {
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
    showToast('Unable to reach server for sign in');
  }
}

function initHiddenAdminShortcuts() {
  el('btnProfileAdminA')?.addEventListener('click', openSiteAdminLoginModal);
  el('btnTrackerAdminA')?.addEventListener('click', openSiteAdminLoginModal);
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

// ---------------- Boot ----------------

(async function boot() {
  loadProfileFromStorage();
  initPwaSupport();
  initHiddenAdminShortcuts();
  bindEvents();
  await initMap();
  await syncServerLatestFix();
  await loadTimeline(false);
  await tryAutoStartBrowserGps();

  // Sync existing profile silently to server (e.g. after Vercel cold start)
  if (state.profile?.id && state.profile?.name) {
    fetch('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.profile),
    }).catch(() => {});
  } else {
    // First-time visit: ask user to create profile
    openProfileModal();
  }

  setInterval(() => {
    syncServerLatestFix();
    loadTimeline(true).catch(() => {});
  }, 2500);

  initBackgroundResilience({
    getLatestPoint: () =>
      state.livePosition && state.profile?.id
        ? {
            ...state.livePosition,
            source: 'gps',
            userId: state.profile.id,
            userName: state.profile.name || '',
          }
        : null,
    onResumeTick: () => {
      if (navigator.geolocation && state.profile?.id) {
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
            await updateLiveHud(pos, 'Live GPS');
            if (
              !state.lastBrowserFix ||
              state.lastBrowserFix.lat !== pos.lat ||
              state.lastBrowserFix.lng !== pos.lng
            ) {
              await persistPoint({ ...pos, source: 'gps' });
              state.lastBrowserFix = pos;
              await loadTimeline(false);
            }
          },
          () => {},
          { enableHighAccuracy: true, maximumAge: 3000, timeout: 10000 }
        );
      }
      syncServerLatestFix();
      loadTimeline(true).catch(() => {});
    },
  });
})();
