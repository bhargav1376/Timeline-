const el = (id) => document.getElementById(id);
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

function forgetKnownProfile(userId) {
  if (!userId) return;
  try {
    const map = JSON.parse(localStorage.getItem(KNOWN_PROFILES_KEY) || '{}');
    delete map[userId];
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

  // Scroll-reactive 3D motion (subtle on desktop; zero downward gap on mobile)
  const onScroll = () => {
    const sy = window.scrollY || 0;
    if (header) header.classList.toggle('is-scrolled', sy > 16);
    const isStacked = window.innerWidth <= 960;
    scrollShiftY = isStacked ? 0 : Math.min(36, sy * 0.1);
    scrollRotZ = isStacked ? Math.sin(sy * 0.008) * 2.5 : Math.sin(sy * 0.008) * 4;
    if (!dragging) {
      baseRotX = isStacked ? Math.min(8, sy * 0.015) : Math.min(12, sy * 0.025);
      applyTransform();
    }
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll, { passive: true });
  onScroll();
}

function initLandingMobileMenu() {
  const toggleBtn = el('landingMenuToggle');
  const nav = el('landingNav');
  if (!toggleBtn || !nav) return;

  const setOpen = (open) => {
    nav.classList.toggle('is-open', open);
    toggleBtn.setAttribute('aria-expanded', String(open));
  };

  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(!nav.classList.contains('is-open'));
  });

  nav.querySelectorAll('a, button').forEach((item) => {
    item.addEventListener('click', () => setOpen(false));
  });

  document.addEventListener('click', (e) => {
    if (nav.classList.contains('is-open') && !nav.contains(e.target) && !toggleBtn.contains(e.target)) {
      setOpen(false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setOpen(false);
  });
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
    const raw = sessionStorage.getItem(PROFILE_STORAGE_KEY) || localStorage.getItem(PROFILE_STORAGE_KEY);
    const parsed = JSON.parse(raw || 'null');
    if (parsed && parsed.id && typeof parsed.name === 'string' && parsed.name.trim().length >= 3) {
      return parsed;
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

async function enforceFirstTimeLandingGate() {
  const saved = getSavedProfile();
  if (!saved) {
    document.documentElement.classList.remove('landing-checking');
    return false;
  }

  try {
    const resp = await fetch(`/api/users/${encodeURIComponent(saved.id)}`);
    if (resp.ok) {
      const data = await resp.json();
      if (data.user) {
        sessionStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(data.user));
        localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(data.user));
        rememberKnownProfile(data.user);
      }
      window.location.replace('/tracker');
      return true;
    }
    if (resp.status === 404) {
      const errData = await resp.json().catch(() => ({}));
      if (!errData.deleted && errData.persistent === false) {
        await fetch('/api/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(saved),
        }).catch(() => { });
        window.location.replace('/tracker');
        return true;
      }
      sessionStorage.removeItem(PROFILE_STORAGE_KEY);
      forgetKnownProfile(saved.id);
      try {
        const storedLocal = JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) || 'null');
        if (!storedLocal || storedLocal.id === saved.id) {
          localStorage.removeItem(PROFILE_STORAGE_KEY);
        }
      } catch {
        localStorage.removeItem(PROFILE_STORAGE_KEY);
      }
      document.documentElement.classList.remove('landing-checking');
      showLandingToast('Your previous profile was removed — create a new profile to continue.');
      return false;
    }
  } catch {
    // Offline: still go to tracker for existing profile
  }
  window.location.replace('/tracker');
  return true;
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

function updateLandingBadgePreview() {
  const dot = el('landingBadgePreview');
  const typedName = el('landingProfileName')?.value.trim() || '';
  const colorVal = selectedProfileColor || '#2563eb';
  if (dot) {
    dot.textContent = typedName ? typedName[0].toUpperCase() : 'BA';
    dot.classList.toggle('is-two-char', !typedName);
    dot.style.background = colorVal;
    dot.style.color = getContrastTextColor(colorVal);
  }
  const isGrad = String(colorVal).includes('gradient');
  el('btnLandingApplySolid')?.classList.toggle('is-active', !isGrad);
  el('btnLandingApplyGradient')?.classList.toggle('is-active', isGrad);
  el('landingColorWellB')?.classList.toggle('hidden', !isGrad);

  const hexMatches = String(colorVal).match(/#[0-9a-fA-F]{6}/g);
  if (hexMatches?.length) {
    if (el('landingCustomColorA')) el('landingCustomColorA').value = hexMatches[0];
    if (hexMatches[1] && el('landingCustomColorB')) el('landingCustomColorB').value = hexMatches[1];
  }
}

function setLandingModalTab(tab = 'create') {
  const isRestore = tab === 'restore';
  el('tabLandingCreateBtn')?.classList.toggle('active', !isRestore);
  el('tabLandingRestoreBtn')?.classList.toggle('active', isRestore);
  el('landingCreatePane')?.classList.toggle('hidden', isRestore);
  el('landingRestorePane')?.classList.toggle('hidden', !isRestore);
  if (isRestore) {
    setTimeout(() => el('landingRestoreIdInput')?.focus(), 40);
  } else {
    setTimeout(() => el('landingProfileName')?.focus(), 40);
  }
}

function openLandingModal(tab = 'create') {
  const saved = getSavedProfile();
  if (tab === 'create' && saved) {
    window.location.href = '/tracker';
    return;
  }
  existingProfileId = '';
  el('landingProfileName').value = '';
  el('landingProfileContact').value = '';
  if (el('landingRestoreIdInput')) el('landingRestoreIdInput').value = '';
  selectedProfileColor = '#2563eb';
  el('landingProfileColors')
    .querySelectorAll('.color-swatch')
    .forEach((s) => s.classList.toggle('selected', s.getAttribute('data-color') === selectedProfileColor));
  updateLandingBadgePreview();
  setLandingModalTab(tab);
  el('landingProfileModal').classList.remove('hidden');
}

function handleLaunchTrackerClick() {
  openLandingModal('create');
}

async function restoreAndLaunchByUniqueId() {
  const uniqueId = el('landingRestoreIdInput')?.value.trim() || '';
  if (!uniqueId) {
    showLandingToast('Enter your Unique ID (e.g. BA-13BA01 or usr_...).');
    el('landingRestoreIdInput')?.focus();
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
      showLandingToast(data.error || 'Account ID not found.');
      return;
    }
    try {
      sessionStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(user));
      localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(user));
      rememberKnownProfile(user);
      if (window.GeoTimelineNative && typeof window.GeoTimelineNative.syncSession === 'function') {
        window.GeoTimelineNative.syncSession(
          JSON.stringify({
            apiBaseUrl: window.location.origin,
            userId: user.id || '',
            userName: user.name || '',
            trackingActive: user.trackingActive !== false,
            trackIntervalSec: Math.max(1, Math.min(3600, Number(user.trackIntervalSec || 5))),
          })
        );
      }
    } catch {
      // Ignore storage errors
    }
    showLandingToast(`Welcome back, ${user.name}!`);
    window.location.href = '/tracker';
  } catch {
    showLandingToast('Unable to verify Unique ID.');
  }
}

async function saveAndLaunchTracker() {
  const name = el('landingProfileName').value.trim().slice(0, 15);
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
    sessionStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(data.user));
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(data.user));
    rememberKnownProfile(data.user);
    if (window.GeoTimelineNative && typeof window.GeoTimelineNative.syncSession === 'function') {
      window.GeoTimelineNative.syncSession(
        JSON.stringify({
          apiBaseUrl: window.location.origin,
          userId: data.user.id,
          userName: data.user.name,
          trackingActive: data.user.trackingActive !== false,
          trackIntervalSec: data.user.trackIntervalSec || 5,
        })
      );
    }
  } catch {
    // Ignore storage errors
  }
  window.location.href = '/tracker';
}

function initProfileLaunch() {
  el('btnLaunchTracker')?.addEventListener('click', handleLaunchTrackerClick);
  el('btnOpenTrackerNav')?.addEventListener('click', handleLaunchTrackerClick);
  el('btnNavRestoreId')?.addEventListener('click', () => openLandingModal('restore'));
  el('btnHeroRestoreId')?.addEventListener('click', () => openLandingModal('restore'));
  el('tabLandingCreateBtn')?.addEventListener('click', () => setLandingModalTab('create'));
  el('tabLandingRestoreBtn')?.addEventListener('click', () => setLandingModalTab('restore'));
  el('btnCloseLandingProfile')?.addEventListener('click', () => {
    el('landingProfileModal')?.classList.add('hidden');
  });
  el('btnCloseLandingRestore')?.addEventListener('click', () => {
    el('landingProfileModal')?.classList.add('hidden');
  });
  el('btnLandingRestoreSubmit')?.addEventListener('click', restoreAndLaunchByUniqueId);
  el('landingRestoreIdInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') restoreAndLaunchByUniqueId();
  });
  el('btnSaveAndLaunch')?.addEventListener('click', saveAndLaunchTracker);
  el('landingProfileName')?.addEventListener('input', updateLandingBadgePreview);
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
        updateLandingBadgePreview();
      });
    });
  el('btnLandingApplySolid')?.addEventListener('click', () => {
    const col = el('landingCustomColorA')?.value || '#2563eb';
    el('landingProfileColors')?.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('selected'));
    selectedProfileColor = col;
    updateLandingBadgePreview();
  });
  el('btnLandingApplyGradient')?.addEventListener('click', () => {
    const colA = el('landingCustomColorA')?.value || '#2563eb';
    const colB = el('landingCustomColorB')?.value || '#06b6d4';
    el('landingProfileColors')?.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('selected'));
    selectedProfileColor = `linear-gradient(135deg, ${colA}, ${colB})`;
    updateLandingBadgePreview();
  });
  el('landingCustomColorA')?.addEventListener('input', () => {
    const colA = el('landingCustomColorA').value;
    const colB = el('landingCustomColorB')?.value || '#06b6d4';
    el('landingProfileColors')?.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('selected'));
    selectedProfileColor = String(selectedProfileColor).includes('gradient')
      ? `linear-gradient(135deg, ${colA}, ${colB})`
      : colA;
    updateLandingBadgePreview();
  });
  el('landingCustomColorB')?.addEventListener('input', () => {
    const colA = el('landingCustomColorA')?.value || '#2563eb';
    const colB = el('landingCustomColorB').value;
    el('landingProfileColors')?.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('selected'));
    selectedProfileColor = `linear-gradient(135deg, ${colA}, ${colB})`;
    updateLandingBadgePreview();
  });
  el('btnCopyOwnerEmail')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText('bhargavchintha123@gmail.com');
      showLandingToast('Copied email: bhargavchintha123@gmail.com');
    } catch {
      showLandingToast('Owner Email: bhargavchintha123@gmail.com');
    }
  });
}

function initInstall() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => { });
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    el('btnLandingWebInstall')?.classList.remove('hidden');
  });

  const handleInstall = async () => {
    if (window.GeoTimelineNative) {
      showLandingToast('Running inside GeoTimeline Native App.');
      return;
    }
    el('btnLandingWebInstall')?.classList.toggle('hidden', !deferredPrompt);
    el('landingInstallModal').classList.remove('hidden');
  };

  el('btnLandingWebInstall')?.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    el('btnLandingWebInstall')?.classList.add('hidden');
    el('landingInstallModal').classList.add('hidden');
  });
  el('btnDownloadLandingApk')?.addEventListener('click', () => {
    showLandingToast('Downloading GeoTimeline.apk… Open it after download to install.');
  });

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
    showLandingToast('Enter both Access ID and Password.');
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
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Continue';
    }
    showLandingToast('Unable to reach server for sign in.');
  }
}

function initHiddenAdminShortcuts() {
  el('toastCloseBtn')?.addEventListener('click', hideLandingToast);
  el('toast')?.addEventListener('mouseenter', () => clearTimeout(showLandingToast._t));
  el('btnLandingProfileAdminA')?.addEventListener('click', openSiteAdminLoginModal);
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

function initLandingDraggableLocate4D() {
  const btn = el('landingLocate4dBtn');
  if (!btn) return;

  const STORAGE_KEY = 'geotimeline_landing_locate4d_pos';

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
        btn.style.transform = `perspective(800px) rotateX(${(-ny * 20 + 10).toFixed(1)}deg) rotateY(${(nx * 22).toFixed(1)}deg) translateY(-5px) scale(1.06)`;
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

  const pulseButton = () => {
    btn.classList.remove('is-locating');
    void btn.offsetWidth;
    btn.classList.add('is-locating');
    setTimeout(() => btn.classList.remove('is-locating'), 750);
  };

  const updateLandingTelemetryUI = (lat, lng, altitude, address) => {
    const latEl = el('landingLat');
    const lngEl = el('landingLng');
    const altEl = el('landingAlt');
    const addrEl = el('landingAddr');
    const chipCoords = el('chipCoords');
    const chipSubAddr = el('chipSubAddr');
    if (latEl) latEl.textContent = Number(lat).toFixed(6);
    if (lngEl) lngEl.textContent = Number(lng).toFixed(6);
    if (altEl) altEl.textContent = altitude && Number(altitude) > 0 ? `${Number(altitude).toFixed(1)} m` : 'Live';
    if (addrEl) addrEl.textContent = address || 'Live GPS Fix';
    if (chipCoords) chipCoords.textContent = `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`;
    if (chipSubAddr && address) chipSubAddr.textContent = address;
  };

  const triggerLocateOnLanding = async () => {
    pulseButton();
    el('heroLiveStrip')?.scrollIntoView({ behavior: 'smooth', block: 'center' });

    if (navigator.geolocation) {
      showLandingToast('Detecting your exact live coordinates…');
      navigator.geolocation.getCurrentPosition(
        async (position) => {
          const c = position.coords;
          const saved = getSavedProfile();
          const lat = Number(c.latitude.toFixed(7));
          const lng = Number(c.longitude.toFixed(7));
          const altitude = Number.isFinite(c.altitude) ? Number(c.altitude.toFixed(1)) : null;
          updateLandingTelemetryUI(lat, lng, altitude, 'Exact Browser GPS');
          try {
            const resp = await fetch('/api/points', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                lat,
                lng,
                accuracy: Number.isFinite(c.accuracy) ? Number(c.accuracy.toFixed(1)) : null,
                altitude,
                speed: Number.isFinite(c.speed) ? Number(c.speed.toFixed(2)) : null,
                heading: Number.isFinite(c.heading) ? Number(c.heading.toFixed(1)) : null,
                timestamp: new Date(position.timestamp || Date.now()).toISOString(),
                source: 'gps',
                userId: saved?.id,
                userName: saved?.name,
              }),
            });
            if (resp.ok) {
              const data = await resp.json();
              if (data.point?.address) {
                updateLandingTelemetryUI(lat, lng, altitude, data.point.address);
              }
            }
          } catch {
            // Keep UI updated even if offline
          }
          pulseButton();
          showLandingToast(`Located: ${lat.toFixed(5)}, ${lng.toFixed(5)}`);
        },
        async () => {
          await loadLivePreview();
          showLandingToast('Synced latest tracked coordinates');
        },
        { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }
      );
      return;
    }

    await loadLivePreview();
    showLandingToast('Synced latest tracked coordinates');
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
      triggerLocateOnLanding();
    }
  };

  btn.addEventListener('pointerup', (e) => finishPointer(e, false));
  btn.addEventListener('pointercancel', (e) => finishPointer(e, true));
}

(async function bootLanding() {
  const redirected = await enforceFirstTimeLandingGate();
  if (redirected) return;
  initInteractive3DStage();
  initLandingMobileMenu();
  initLandingDraggableLocate4D();
  initProfileLaunch();
  initInstall();
  initHiddenAdminShortcuts();
  loadLivePreview();
  setInterval(loadLivePreview, 5000);
})();
