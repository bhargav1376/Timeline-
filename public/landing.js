import { queuePendingPoint, initBackgroundResilience } from './bg-tracker.js';

const el = (id) => document.getElementById(id);
const PROFILE_STORAGE_KEY = 'geotimeline_profile';

let deferredPrompt = null;
let selectedProfileColor = '#2563eb';
let existingProfileId = '';

function initInteractive3DStage() {
  const stage = el('hero3dStage');
  const card = el('stage3dCard');
  const header = el('landingHeader');
  if (!stage || !card) return;

  let baseRotX = 0;
  let baseRotY = 0;
  let scrollShiftY = 0;
  let scrollRotZ = 0;
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let dragOffsetX = 0;
  let dragOffsetY = 0;

  const applyTransform = () => {
    card.style.transform = `translate3d(${dragOffsetX.toFixed(1)}px, ${(scrollShiftY + dragOffsetY).toFixed(1)}px, 0) rotateY(${baseRotY.toFixed(1)}deg) rotateX(${baseRotX.toFixed(1)}deg) rotateZ(${scrollRotZ.toFixed(1)}deg)`;
  };

  // Interactive hover & drag rotation/movement on 3D globe card
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    card.classList.add('is-dragging');
    stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener('pointermove', (e) => {
    if (dragging) {
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      dragOffsetX = Math.max(-45, Math.min(45, dx * 0.35));
      dragOffsetY = Math.max(-45, Math.min(45, dy * 0.35));
      baseRotY = Math.max(-28, Math.min(28, dx * 0.22));
      baseRotX = Math.max(-28, Math.min(28, -dy * 0.22));
      applyTransform();
      return;
    }

    if (e.pointerType !== 'mouse') return;
    const rect = stage.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;
    baseRotY = nx * 18;
    baseRotX = -ny * 18;
    applyTransform();
  });

  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    card.classList.remove('is-dragging');
    if (stage.hasPointerCapture(e.pointerId)) {
      stage.releasePointerCapture(e.pointerId);
    }
    dragOffsetX = 0;
    dragOffsetY = 0;
    baseRotX = 0;
    baseRotY = 0;
    applyTransform();
  };

  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener('pointerleave', () => {
    if (!dragging) {
      baseRotX = 0;
      baseRotY = 0;
      applyTransform();
    }
  });

  // Scroll-reactive 3D motion (moves smoothly up & down as user scrolls)
  const onScroll = () => {
    const sy = window.scrollY || 0;
    if (header) header.classList.toggle('is-scrolled', sy > 16);
    const maxShift = Math.min(110, sy * 0.28);
    scrollShiftY = maxShift;
    scrollRotZ = Math.sin(sy * 0.008) * 4;
    if (!dragging) {
      baseRotX = Math.min(14, sy * 0.03);
      applyTransform();
    }
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
}

async function loadLivePreview() {
  try {
    const resp = await fetch('/api/latest');
    if (!resp.ok) return;
    const { latest } = await resp.json();
    if (!latest) return;

    const lat = Number(latest.lat);
    const lng = Number(latest.lng);
    el('landingLat').textContent = lat.toFixed(6);
    el('landingLng').textContent = lng.toFixed(6);
    el('landingAlt').textContent =
      latest.altitude && Number(latest.altitude) > 0 ? `${Number(latest.altitude).toFixed(1)} m` : '—';
    el('landingAddr').textContent = latest.address || 'Live Area';

    el('chipCoords').textContent = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    const sub = el('chipSubAddr');
    if (sub) {
      sub.textContent = latest.address || 'Live Coordinates';
    }
  } catch {
    // Ignore preview errors
  }
}

function showLandingToast(msg) {
  const toast = el('toast');
  const msgEl = el('toastMsg');
  if (!toast || !msgEl) return;
  msgEl.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(showLandingToast._t);
  showLandingToast._t = setTimeout(() => toast.classList.add('hidden'), 4500);
}

function hideLandingToast() {
  clearTimeout(showLandingToast._t);
  el('toast')?.classList.add('hidden');
}

function getSavedProfile() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) || 'null');
    if (parsed && parsed.id && typeof parsed.name === 'string' && parsed.name.trim().length >= 3) {
      return parsed;
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

function handleLaunchTrackerClick() {
  const saved = getSavedProfile();
  if (saved) {
    // Profile already created — go straight to tracker without asking again
    window.location.href = '/tracker';
    return;
  }

  existingProfileId = '';
  el('landingProfileName').value = '';
  el('landingProfileContact').value = '';
  selectedProfileColor = '#2563eb';
  el('landingProfileColors')
    .querySelectorAll('.color-swatch')
    .forEach((s) => s.classList.toggle('selected', s.getAttribute('data-color') === selectedProfileColor));
  el('landingProfileModal').classList.remove('hidden');
  setTimeout(() => el('landingProfileName').focus(), 40);
}

async function saveAndLaunchTracker() {
  const name = el('landingProfileName').value.trim();
  if (name.length < 3) {
    showLandingToast('Profile name must be at least 3 characters.');
    el('landingProfileName').focus();
    return;
  }

  const contact = el('landingProfileContact').value.trim();
  const resp = await fetch('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: existingProfileId || undefined,
      name,
      contact,
      avatarColor: selectedProfileColor,
    }),
  });
  const data = await resp.json();
  if (!resp.ok) {
    showLandingToast(data.error || 'Could not save profile.');
    return;
  }

  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(data.user));
  } catch {
    // Ignore storage errors
  }
  window.location.href = '/tracker';
}

function initProfileLaunch() {
  el('btnLaunchTracker')?.addEventListener('click', handleLaunchTrackerClick);
  el('btnOpenTrackerNav')?.addEventListener('click', handleLaunchTrackerClick);
  el('btnCloseLandingProfile')?.addEventListener('click', () => {
    el('landingProfileModal')?.classList.add('hidden');
  });
  el('btnSaveAndLaunch')?.addEventListener('click', saveAndLaunchTracker);
  el('landingProfileName')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveAndLaunchTracker();
  });
  el('landingProfileColors')
    ?.querySelectorAll('.color-swatch')
    .forEach((swatch) => {
      swatch.addEventListener('click', () => {
        el('landingProfileColors')
          .querySelectorAll('.color-swatch')
          .forEach((s) => s.classList.remove('selected'));
        swatch.classList.add('selected');
        selectedProfileColor = swatch.getAttribute('data-color') || '#2563eb';
      });
    });
}

function initInstall() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
  });

  const handleInstall = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      await deferredPrompt.userChoice;
      deferredPrompt = null;
      return;
    }
    el('landingInstallModal').classList.remove('hidden');
  };

  el('landingInstallBtn')?.addEventListener('click', handleInstall);
  el('heroInstallBtn')?.addEventListener('click', handleInstall);
  el('closeLandingInstall')?.addEventListener('click', () => {
    el('landingInstallModal').classList.add('hidden');
  });
}

function openSiteAdminLoginModal() {
  el('landingProfileModal')?.classList.add('hidden');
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
    showLandingToast('Enter both Access ID and Password.');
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
      showLandingToast(data.error || 'Invalid Access ID or Password.');
      if (el('siteAdminPasswordInput')) {
        el('siteAdminPasswordInput').value = '';
        el('siteAdminPasswordInput').focus();
      }
      return;
    }
    sessionStorage.setItem('geotimeline_admin_token', data.token);
    el('siteAdminLoginModal')?.classList.add('hidden');
    showLandingToast('Signed in — opening console…');
    window.location.href = '/admin';
  } catch {
    showLandingToast('Unable to reach server for sign in.');
  }
}

function initHiddenAdminShortcuts() {
  el('toastCloseBtn')?.addEventListener('click', hideLandingToast);
  el('toast')?.addEventListener('mouseenter', () => clearTimeout(showLandingToast._t));
  el('btnLandingAdminA')?.addEventListener('click', openSiteAdminLoginModal);
  el('btnLandingProfileAdminA')?.addEventListener('click', openSiteAdminLoginModal);
  el('btnCancelSiteAdminLogin')?.addEventListener('click', () => {
    el('siteAdminLoginModal')?.classList.add('hidden');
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

  const brand = el('landingSecretBrand');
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

function initLandingBackgroundGps() {
  const saved = getSavedProfile();
  if (!saved || !navigator.geolocation) return;

  let lastFix = null;
  let lastSavedFix = null;

  const saveFix = async (position) => {
    const c = position.coords;
    const pos = {
      lat: Number(c.latitude.toFixed(7)),
      lng: Number(c.longitude.toFixed(7)),
      accuracy: Number.isFinite(c.accuracy) ? Number(c.accuracy.toFixed(1)) : null,
      altitude: Number.isFinite(c.altitude) ? Number(c.altitude.toFixed(1)) : null,
      speed: Number.isFinite(c.speed) ? Number(c.speed.toFixed(2)) : null,
      heading: Number.isFinite(c.heading) ? Number(c.heading.toFixed(1)) : null,
      timestamp: new Date(position.timestamp || Date.now()).toISOString(),
      source: 'gps',
      userId: saved.id,
      userName: saved.name,
    };
    lastFix = pos;
    if (lastSavedFix && lastSavedFix.lat === pos.lat && lastSavedFix.lng === pos.lng) return;
    lastSavedFix = pos;
    try {
      const resp = await fetch('/api/points', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pos),
      });
      if (!resp.ok) throw new Error('Offline');
    } catch {
      await queuePendingPoint(pos);
    }
  };

  navigator.geolocation.watchPosition(saveFix, () => {}, {
    enableHighAccuracy: true,
    maximumAge: 3000,
    timeout: 15000,
  });

  initBackgroundResilience({
    getLatestPoint: () => lastFix,
    onResumeTick: () => {
      navigator.geolocation.getCurrentPosition(saveFix, () => {}, {
        enableHighAccuracy: true,
        maximumAge: 3000,
        timeout: 10000,
      });
    },
  });
}

initInteractive3DStage();
initProfileLaunch();
initInstall();
initHiddenAdminShortcuts();
initLandingBackgroundGps();
loadLivePreview();
setInterval(loadLivePreview, 5000);
