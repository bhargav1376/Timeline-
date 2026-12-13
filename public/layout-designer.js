/**
 * Shared Dual-Side Drag & Dock Layout Studio and 60fps Panel Resizer for GeoTimeline.
 * Keeps each user account's layout isolated (new users start clean at default)
 * while syncing customized layouts & widths across any device via /api/layout.
 */

function readLayoutPrefs(storageKey, defaults) {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) || 'null');
    if (raw && typeof raw === 'object') {
      const legacyOrder = Array.isArray(raw.order) ? raw.order : null;
      const zones =
        raw.zones && typeof raw.zones === 'object'
          ? {
              left: Array.isArray(raw.zones.left) ? raw.zones.left : [...defaults.zones.left],
              right: Array.isArray(raw.zones.right) ? raw.zones.right : [...defaults.zones.right],
            }
          : {
              left: legacyOrder ? [...legacyOrder] : [...defaults.zones.left],
              right: [...defaults.zones.right],
            };
      return {
        dock: typeof raw.dock === 'string' ? raw.dock : defaults.dock,
        controlsCorner: typeof raw.controlsCorner === 'string' ? raw.controlsCorner : defaults.controlsCorner,
        zones,
        hidden: Array.isArray(raw.hidden) ? raw.hidden : [],
        heroSwap: Boolean(raw.heroSwap),
        studioPos: raw.studioPos && typeof raw.studioPos === 'object' ? raw.studioPos : null,
        widths: raw.widths && typeof raw.widths === 'object' ? raw.widths : null,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      };
    }
  } catch {
    // Ignore malformed layout storage
  }
  return {
    dock: defaults.dock,
    controlsCorner: defaults.controlsCorner,
    zones: { left: [...defaults.zones.left], right: [...defaults.zones.right] },
    hidden: [],
    heroSwap: false,
    studioPos: null,
    widths: null,
    updatedAt: '',
  };
}

function writeLayoutPrefs(storageKey, prefs) {
  if (!storageKey) return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

export function initDualSidebarResizers({
  workspaceSelector = '.workspace',
  leftSelector = '.sidebar-left',
  leftResizerId = 'sidebarResizer',
  rightSelector = '.sidebar-right',
  rightResizerId = 'rightSidebarResizer',
  mapStageSelector = '.map-stage',
  defaultLeftWidth = 395,
  defaultRightWidth = 360,
  onResize = null,
  onCommitWidths = null,
}) {
  const workspace = document.querySelector(workspaceSelector);
  const leftPanel = document.querySelector(leftSelector);
  const rightPanel = rightSelector ? document.querySelector(rightSelector) : null;
  const leftResizer = document.getElementById(leftResizerId);
  const rightResizer = rightResizerId ? document.getElementById(rightResizerId) : null;
  const mapStage = document.querySelector(mapStageSelector);

  const currentWidths = () => ({
    left: parseInt(leftPanel?.style.getPropertyValue('--sidebar-width') || '', 10) || null,
    right: parseInt(rightPanel?.style.getPropertyValue('--sidebar-width') || '', 10) || null,
    mapH: parseInt(mapStage?.style.getPropertyValue('--mobile-map-height') || '', 10) || null,
  });

  let resizeRaf = 0;
  const fireResize = (immediate = false) => {
    if (typeof onResize !== 'function') return;
    if (immediate) {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = 0;
      onResize();
      return;
    }
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      onResize();
    });
  };

  function bindResizer(resizer, panel, side, defaultWidth) {
    if (!resizer || !panel) return;
    let dragging = false;

    resizer.addEventListener('pointerdown', (e) => {
      dragging = true;
      document.body.classList.add('is-resizing-panel');
      resizer.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    resizer.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const isTopMap = workspace?.classList.contains('layout-map-top');
      const isTopPanel = workspace?.classList.contains('layout-panel-top');
      const isSwappedDock = workspace?.classList.contains('layout-sidebar-right');
      const stackedMobile = window.innerWidth <= 900;

      if ((stackedMobile && !isTopPanel) || isTopMap) {
        if (mapStage) {
          const top = mapStage.getBoundingClientRect().top;
          const maxH = Math.max(240, Math.round(window.innerHeight * 0.74));
          const nextH = Math.max(190, Math.min(maxH, Math.round(e.clientY - top)));
          mapStage.style.setProperty('--mobile-map-height', `${nextH}px`);
        }
      } else if (isTopPanel) {
        const top = panel.getBoundingClientRect().top;
        const maxH = Math.max(220, Math.round(window.innerHeight * 0.68));
        const nextH = Math.max(180, Math.min(maxH, Math.round(e.clientY - top)));
        panel.style.setProperty('--split-panel-height', `${nextH}px`);
      } else {
        const growsFromRight = side === 'right' ? !isSwappedDock : isSwappedDock;
        const rect = panel.getBoundingClientRect();
        const raw = growsFromRight ? rect.right - e.clientX : e.clientX - rect.left;
        const maxW = Math.max(300, Math.min(680, window.innerWidth - 360));
        const nextW = Math.max(260, Math.min(maxW, Math.round(raw)));
        panel.style.setProperty('--sidebar-width', `${nextW}px`);
      }
      fireResize(false);
    });

    const stopDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      document.body.classList.remove('is-resizing-panel');
      if (e && resizer.hasPointerCapture(e.pointerId)) {
        resizer.releasePointerCapture(e.pointerId);
      }
      fireResize(true);
      if (typeof onCommitWidths === 'function') {
        onCommitWidths(currentWidths());
      }
    };
    resizer.addEventListener('pointerup', stopDrag);
    resizer.addEventListener('pointercancel', stopDrag);
    resizer.addEventListener('dblclick', () => {
      panel.style.setProperty('--sidebar-width', `${defaultWidth}px`);
      if (mapStage) mapStage.style.setProperty('--mobile-map-height', '42vh');
      fireResize(true);
      if (typeof onCommitWidths === 'function') {
        onCommitWidths(currentWidths());
      }
    });
  }

  bindResizer(leftResizer, leftPanel, 'left', defaultLeftWidth);
  bindResizer(rightResizer, rightPanel, 'right', defaultRightWidth);
}

export function initLayoutDesigner({
  storageKey,
  toggleButtonId,
  containerSelector,
  rightContainerSelector = '',
  workspaceSelector = '.workspace',
  mapControlsSelector = '.map-floating-controls',
  heroGridSelector = '',
  defaultDock = 'sidebar-left',
  defaultCorner = 'top-right',
  isLanding = false,
  cloudScope = '',
  cloudUserId = '',
  getAuthHeaders = null,
  onLayoutChange = null,
}) {
  const leftContainer = document.querySelector(containerSelector);
  const rightContainer = rightContainerSelector ? document.querySelector(rightContainerSelector) : null;
  const toggleBtn = document.getElementById(toggleButtonId);
  if (!leftContainer) return null;

  const zonesList = rightContainer
    ? [
        { name: 'left', el: leftContainer },
        { name: 'right', el: rightContainer },
      ]
    : [{ name: 'left', el: leftContainer }];

  const getZoneItems = (zoneEl) =>
    zoneEl ? Array.from(zoneEl.children).filter((n) => n.hasAttribute('data-layout-item')) : [];

  const getAllItems = () => zonesList.flatMap((z) => getZoneItems(z.el));

  const defaultLeftOrder = getZoneItems(leftContainer).map((el) => el.getAttribute('data-layout-item'));
  const defaultRightOrder = getZoneItems(rightContainer).map((el) => el.getAttribute('data-layout-item'));
  const createDefaultPrefs = () => ({
    dock: defaultDock,
    controlsCorner: defaultCorner,
    zones: { left: [...defaultLeftOrder], right: [...defaultRightOrder] },
    hidden: [],
    heroSwap: false,
    studioPos: null,
    widths: null,
    updatedAt: '',
  });

  let activeStorageKey = storageKey;
  let activeCloudScope = cloudScope;
  let activeCloudUserId = cloudUserId || '';
  let prefs = readLayoutPrefs(activeStorageKey, createDefaultPrefs());
  let editing = false;
  let lastAppliedSig = '';
  let cloudSaveTimer = null;

  const workspace = workspaceSelector ? document.querySelector(workspaceSelector) : null;
  const mapControls = mapControlsSelector ? document.querySelector(mapControlsSelector) : null;
  const mapStage = document.querySelector('.map-stage');
  const heroGrid = heroGridSelector ? document.querySelector(heroGridSelector) : null;

  let studio = document.getElementById('layoutDesignerStudio');
  if (!studio) {
    studio = document.createElement('div');
    studio.id = 'layoutDesignerStudio';
    studio.className = 'layout-studio-bar hidden';
    studio.setAttribute('role', 'region');
    studio.setAttribute('aria-label', 'Layout Customizer Controls');
    document.body.appendChild(studio);
  }

  function scheduleCloudSave() {
    if (!activeCloudScope) return;
    clearTimeout(cloudSaveTimer);
    cloudSaveTimer = setTimeout(async () => {
      try {
        const hdrs = {
          'Content-Type': 'application/json',
          ...(typeof getAuthHeaders === 'function' ? getAuthHeaders() : {}),
        };
        await fetch('/api/layout', {
          method: 'POST',
          headers: hdrs,
          keepalive: true,
          body: JSON.stringify({
            scope: activeCloudScope,
            userId: activeCloudUserId,
            layout: prefs,
          }),
        });
      } catch {
        // Keep local cache if offline
      }
    }, 180);
  }

  function saveAndSync(syncCloud = true) {
    prefs.updatedAt = new Date().toISOString();
    writeLayoutPrefs(activeStorageKey, prefs);
    if (syncCloud) scheduleCloudSave();
  }

  function updateZoneStates() {
    if (!workspace) return;
    const hiddenSet = new Set(prefs.hidden || []);
    const hasVisibleIn = (zoneEl) =>
      getZoneItems(zoneEl).some(
        (n) => n.getAttribute('data-layout-required') === 'true' || !hiddenSet.has(n.getAttribute('data-layout-item'))
      );

    const leftActive = hasVisibleIn(leftContainer);
    const rightActive = rightContainer ? hasVisibleIn(rightContainer) : false;

    leftContainer.classList.toggle('is-zone-empty', !leftActive);
    rightContainer?.classList.toggle('is-zone-empty', !rightActive);
    workspace.classList.toggle('has-left-panel', leftActive || editing);
    workspace.classList.toggle('has-right-panel', rightActive || (Boolean(rightContainer) && editing));

    for (const z of zonesList) {
      for (const item of getZoneItems(z.el)) {
        const swapBtn = item.querySelector('[data-layout-swap-side]');
        if (swapBtn) {
          const toRight = z.name === 'left';
          swapBtn.textContent = toRight ? '→ R' : '← L';
          swapBtn.title = toRight ? 'Move to Right side' : 'Move to Left side';
        }
      }
    }
  }

  function applyStudioPosition() {
    if (prefs.studioPos && Number.isFinite(prefs.studioPos.left) && Number.isFinite(prefs.studioPos.top)) {
      const maxL = Math.max(12, window.innerWidth - Math.min(studio.offsetWidth || 320, window.innerWidth - 24) - 12);
      const maxT = Math.max(12, window.innerHeight - (studio.offsetHeight || 96) - 12);
      studio.style.left = `${Math.max(12, Math.min(maxL, prefs.studioPos.left))}px`;
      studio.style.top = `${Math.max(12, Math.min(maxT, prefs.studioPos.top))}px`;
      studio.style.bottom = 'auto';
      studio.style.transform = 'none';
    } else {
      studio.style.left = '';
      studio.style.top = '';
      studio.style.bottom = '';
      studio.style.transform = '';
    }
  }

  function applySavedWidths() {
    const w = prefs.widths;
    if (w && Number.isFinite(w.left) && w.left >= 260 && w.left <= 760) {
      leftContainer.style.setProperty('--sidebar-width', `${w.left}px`);
    } else {
      leftContainer.style.removeProperty('--sidebar-width');
    }
    if (rightContainer) {
      if (w && Number.isFinite(w.right) && w.right >= 260 && w.right <= 760) {
        rightContainer.style.setProperty('--sidebar-width', `${w.right}px`);
      } else {
        rightContainer.style.removeProperty('--sidebar-width');
      }
    }
    if (mapStage) {
      if (w && Number.isFinite(w.mapH) && w.mapH >= 190 && w.mapH <= window.innerHeight * 0.74) {
        mapStage.style.setProperty('--mobile-map-height', `${w.mapH}px`);
      } else {
        mapStage.style.removeProperty('--mobile-map-height');
      }
    }
  }

  function computeLayoutSig() {
    return JSON.stringify({
      dock: prefs.dock || defaultDock,
      controlsCorner: prefs.controlsCorner || defaultCorner,
      zones: prefs.zones,
      hidden: prefs.hidden,
      heroSwap: Boolean(prefs.heroSwap),
      widths: prefs.widths || null,
    });
  }

  function applyPreferences(forceApply = false) {
    const sig = computeLayoutSig();
    if (!forceApply && sig === lastAppliedSig) return;
    lastAppliedSig = sig;

    if (workspace) {
      workspace.classList.remove(
        'layout-sidebar-left',
        'layout-sidebar-right',
        'layout-map-top',
        'layout-panel-top'
      );
      workspace.classList.add(`layout-${prefs.dock || defaultDock}`);
    }

    if (mapControls) {
      mapControls.classList.remove(
        'controls-top-right',
        'controls-top-left',
        'controls-bottom-left',
        'controls-bottom-right'
      );
      mapControls.classList.add(`controls-${prefs.controlsCorner || defaultCorner}`);
    }

    if (heroGrid) {
      heroGrid.classList.toggle('is-hero-swapped', Boolean(prefs.heroSwap));
    }

    const itemsByKey = new Map(getAllItems().map((el) => [el.getAttribute('data-layout-item'), el]));
    const placed = new Set();
    const hiddenSet = new Set(prefs.hidden || []);

    const placeKey = (targetContainer, key) => {
      const node = itemsByKey.get(key);
      if (!node || placed.has(key)) return;
      placed.add(key);
      targetContainer.appendChild(node);
      const isRequired = node.getAttribute('data-layout-required') === 'true';
      const isHidden = !isRequired && hiddenSet.has(key);
      node.classList.toggle('layout-widget-hidden', isHidden);
      const eyeBtn = node.querySelector('[data-layout-eye]');
      if (eyeBtn) {
        eyeBtn.textContent = isHidden ? 'Show' : 'Hide';
        eyeBtn.classList.toggle('is-off', isHidden);
      }
    };

    for (const key of prefs.zones?.left || []) placeKey(leftContainer, key);
    if (rightContainer) {
      for (const key of prefs.zones?.right || []) placeKey(rightContainer, key);
    }
    for (const key of itemsByKey.keys()) {
      if (!placed.has(key)) placeKey(leftContainer, key);
    }

    applySavedWidths();
    updateZoneStates();
    syncStudioButtons();
    applyStudioPosition();
    if (typeof onLayoutChange === 'function') onLayoutChange(prefs);
  }

  function persistFromDom() {
    prefs.zones = {
      left: getZoneItems(leftContainer).map((el) => el.getAttribute('data-layout-item')),
      right: getZoneItems(rightContainer).map((el) => el.getAttribute('data-layout-item')),
    };
    saveAndSync(true);
    lastAppliedSig = computeLayoutSig();
    updateZoneStates();
    if (typeof onLayoutChange === 'function') onLayoutChange(prefs);
  }

  function moveItemVertical(node, direction) {
    const parent = node.parentElement;
    if (!parent) return;
    const siblings = getZoneItems(parent);
    const idx = siblings.indexOf(node);
    const targetIdx = idx + direction;
    if (idx === -1 || targetIdx < 0 || targetIdx >= siblings.length) return;
    if (direction < 0) parent.insertBefore(node, siblings[targetIdx]);
    else parent.insertBefore(siblings[targetIdx], node);
    persistFromDom();
  }

  function swapItemSide(node) {
    if (!rightContainer) return;
    const target = node.parentElement === leftContainer ? rightContainer : leftContainer;
    target.appendChild(node);
    persistFromDom();
  }

  function attachWidgetToolbars() {
    for (const item of getAllItems()) {
      if (item.querySelector('.layout-widget-bar')) continue;
      item.classList.add('layout-customizable-item');
      const key = item.getAttribute('data-layout-item');
      const label = item.getAttribute('data-layout-label') || key;
      const isRequired = item.getAttribute('data-layout-required') === 'true';

      const bar = document.createElement('div');
      bar.className = 'layout-widget-bar';
      bar.innerHTML = `
        <button type="button" class="layout-bar-handle" data-layout-handle title="Drag ${label} anywhere">
          <span aria-hidden="true">⋮⋮</span>
          <span>${label}</span>
        </button>
        <div class="layout-bar-actions">
          ${rightContainer ? '<button type="button" class="layout-mini-action" data-layout-swap-side>→ R</button>' : ''}
          <button type="button" class="layout-mini-action" data-layout-up title="Move up" aria-label="Move ${label} up">↑</button>
          <button type="button" class="layout-mini-action" data-layout-down title="Move down" aria-label="Move ${label} down">↓</button>
          ${isRequired ? '' : `<button type="button" class="layout-mini-action" data-layout-eye title="Show or hide ${label}">Hide</button>`}
        </div>
      `;
      item.prepend(bar);

      bar.querySelector('[data-layout-swap-side]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        swapItemSide(item);
      });
      bar.querySelector('[data-layout-up]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        moveItemVertical(item, -1);
      });
      bar.querySelector('[data-layout-down]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        moveItemVertical(item, 1);
      });
      bar.querySelector('[data-layout-eye]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const hiddenSet = new Set(prefs.hidden || []);
        if (hiddenSet.has(key)) hiddenSet.delete(key);
        else hiddenSet.add(key);
        prefs.hidden = [...hiddenSet];
        saveAndSync(true);
        applyPreferences(true);
      });

      const handle = bar.querySelector('[data-layout-handle]');
      handle.addEventListener('pointerdown', (startEv) => {
        if (!editing || (startEv.button !== undefined && startEv.button !== 0 && startEv.pointerType === 'mouse')) {
          return;
        }
        startEv.preventDefault();
        startEv.stopPropagation();

        document.querySelectorAll('.layout-drag-ghost, .layout-drop-indicator').forEach((n) => n.remove());

        item.classList.add('is-layout-dragging');
        const ghost = document.createElement('div');
        ghost.className = 'layout-drag-ghost';
        ghost.textContent = `⋮⋮ ${label}`;
        ghost.style.left = `${startEv.clientX + 12}px`;
        ghost.style.top = `${startEv.clientY + 12}px`;
        document.body.appendChild(ghost);

        const indicator = document.createElement('div');
        indicator.className = 'layout-drop-indicator';

        let dropZoneEl = item.parentElement || leftContainer;
        let dropBeforeNode = null;
        let dragRaf = 0;
        let lastX = startEv.clientX;
        let lastY = startEv.clientY;

        const updateDropTarget = (clientX, clientY) => {
          let chosenZone = null;
          for (const z of zonesList) {
            z.el.classList.remove('is-drop-hover');
            const rect = z.el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            if (
              clientX >= rect.left - 28 &&
              clientX <= rect.right + 28 &&
              clientY >= rect.top - 24 &&
              clientY <= rect.bottom + 24
            ) {
              chosenZone = z.el;
            }
          }

          if (!chosenZone && rightContainer) {
            const rightRect = rightContainer.getBoundingClientRect();
            const leftRect = leftContainer.getBoundingClientRect();
            if (rightRect.width > 0 && clientX >= rightRect.left - 40) {
              chosenZone = rightContainer;
            } else if (leftRect.width > 0 && clientX <= leftRect.right + 40) {
              chosenZone = leftContainer;
            } else if (rightRect.width > 0) {
              const distL = Math.abs(clientX - (leftRect.left + leftRect.width / 2));
              const distR = Math.abs(clientX - (rightRect.left + rightRect.width / 2));
              chosenZone = distR < distL ? rightContainer : leftContainer;
            }
          }
          if (!chosenZone) chosenZone = item.parentElement || leftContainer;

          dropZoneEl = chosenZone;
          dropZoneEl.classList.add('is-drop-hover');

          const siblings = getZoneItems(dropZoneEl).filter((n) => n !== item);
          dropBeforeNode = null;
          for (const sib of siblings) {
            const rect = sib.getBoundingClientRect();
            if (clientY < rect.top + rect.height / 2) {
              dropBeforeNode = sib;
              break;
            }
          }

          if (dropBeforeNode) {
            dropZoneEl.insertBefore(indicator, dropBeforeNode);
          } else {
            dropZoneEl.appendChild(indicator);
          }
        };

        const cleanupDrag = (commitDrop) => {
          if (dragRaf) cancelAnimationFrame(dragRaf);
          window.removeEventListener('pointermove', onWindowMove);
          window.removeEventListener('pointerup', onWindowUp);
          window.removeEventListener('pointercancel', onWindowCancel);
          window.removeEventListener('blur', onWindowCancel);

          item.classList.remove('is-layout-dragging');
          for (const z of zonesList) z.el.classList.remove('is-drop-hover');
          ghost.remove();
          indicator.remove();

          if (commitDrop && dropZoneEl) {
            if (dropBeforeNode && dropBeforeNode.parentElement === dropZoneEl) {
              dropZoneEl.insertBefore(item, dropBeforeNode);
            } else {
              dropZoneEl.appendChild(item);
            }
            persistFromDom();
          }
        };

        const onWindowMove = (moveEv) => {
          lastX = moveEv.clientX;
          lastY = moveEv.clientY;
          ghost.style.left = `${lastX + 12}px`;
          ghost.style.top = `${lastY + 12}px`;
          if (dragRaf) return;
          dragRaf = requestAnimationFrame(() => {
            dragRaf = 0;
            updateDropTarget(lastX, lastY);
          });
        };

        const onWindowUp = (upEv) => {
          updateDropTarget(upEv.clientX, upEv.clientY);
          cleanupDrag(true);
        };

        const onWindowCancel = () => {
          cleanupDrag(false);
        };

        window.addEventListener('pointermove', onWindowMove);
        window.addEventListener('pointerup', onWindowUp);
        window.addEventListener('pointercancel', onWindowCancel);
        window.addEventListener('blur', onWindowCancel);
      });
    }
  }

  function makeStudioDraggable() {
    const head = studio.querySelector('.layout-studio-head');
    if (!head || head._dragReady) return;
    head._dragReady = true;
    head.style.cursor = 'grab';
    head.style.touchAction = 'none';

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origL = 0;
    let origT = 0;

    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      const rect = studio.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origL = rect.left;
      origT = rect.top;
      studio.style.left = `${origL}px`;
      studio.style.top = `${origT}px`;
      studio.style.bottom = 'auto';
      studio.style.transform = 'none';
      head.style.cursor = 'grabbing';
      head.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    head.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const maxL = Math.max(12, window.innerWidth - studio.offsetWidth - 12);
      const maxT = Math.max(12, window.innerHeight - studio.offsetHeight - 12);
      const left = Math.max(12, Math.min(maxL, Math.round(origL + (e.clientX - startX))));
      const top = Math.max(12, Math.min(maxT, Math.round(origT + (e.clientY - startY))));
      studio.style.left = `${left}px`;
      studio.style.top = `${top}px`;
      prefs.studioPos = { left, top };
    });

    const endStudioDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      head.style.cursor = 'grab';
      if (e && head.hasPointerCapture(e.pointerId)) {
        head.releasePointerCapture(e.pointerId);
      }
      saveAndSync(false);
    };
    head.addEventListener('pointerup', endStudioDrag);
    head.addEventListener('pointercancel', endStudioDrag);
  }

  function renderStudioContents() {
    if (isLanding) {
      studio.innerHTML = `
        <div class="layout-studio-head" title="Drag toolbar anywhere">
          <div class="layout-studio-title-group">
            <strong>⋮⋮ Customize Home Layout</strong>
            <span class="layout-studio-hint">Drag any section ⋮⋮ anywhere</span>
          </div>
          <button type="button" class="layout-studio-close" id="layoutCloseBtn" aria-label="Close customize layout" title="Close">✕</button>
        </div>
        <div class="layout-studio-controls">
          <div class="layout-chip-group">
            <span class="layout-chip-label">Hero 3D:</span>
            <button type="button" class="layout-chip-btn" data-hero-swap="false">Globe Right</button>
            <button type="button" class="layout-chip-btn" data-hero-swap="true">Globe Left</button>
          </div>
          <div class="layout-chip-group layout-studio-end">
            <button type="button" class="layout-chip-btn layout-chip-reset" id="layoutResetBtn">↺ Reset</button>
            <button type="button" class="layout-chip-btn layout-chip-done" id="layoutDoneBtn">✓ Done</button>
          </div>
        </div>
      `;
    } else {
      studio.innerHTML = `
        <div class="layout-studio-head" title="Drag toolbar anywhere">
          <div class="layout-studio-title-group">
            <strong>⋮⋮ Customize Layout</strong>
            <span class="layout-studio-hint">Drag cards ⋮⋮ Left or Right • Move toolbar anywhere</span>
          </div>
          <button type="button" class="layout-studio-close" id="layoutCloseBtn" aria-label="Close customize layout" title="Close">✕</button>
        </div>
        <div class="layout-studio-controls">
          <div class="layout-chip-group">
            <span class="layout-chip-label">Layout:</span>
            <button type="button" class="layout-chip-btn" data-dock="sidebar-left">◧ Left / Split</button>
            <button type="button" class="layout-chip-btn" data-dock="sidebar-right">◨ Flip</button>
            <button type="button" class="layout-chip-btn" data-dock="panel-top">⬒ Top</button>
            <button type="button" class="layout-chip-btn" data-dock="map-top">⬓ Bottom</button>
          </div>
          <div class="layout-chip-group">
            <span class="layout-chip-label">Map Buttons:</span>
            <button type="button" class="layout-chip-btn" data-corner="top-left">↖</button>
            <button type="button" class="layout-chip-btn" data-corner="top-right">↗</button>
            <button type="button" class="layout-chip-btn" data-corner="bottom-left">↙</button>
            <button type="button" class="layout-chip-btn" data-corner="bottom-right">↘</button>
          </div>
          <div class="layout-chip-group layout-studio-end">
            <button type="button" class="layout-chip-btn layout-chip-reset" id="layoutResetBtn">↺ Reset</button>
            <button type="button" class="layout-chip-btn layout-chip-done" id="layoutDoneBtn">✓ Done</button>
          </div>
        </div>
      `;
    }

    makeStudioDraggable();

    studio.querySelector('#layoutCloseBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      setEditing(false);
    });

    studio.querySelectorAll('[data-dock]').forEach((btn) => {
      btn.addEventListener('click', () => {
        prefs.dock = btn.getAttribute('data-dock');
        saveAndSync(true);
        applyPreferences(true);
      });
    });

    studio.querySelectorAll('[data-corner]').forEach((btn) => {
      btn.addEventListener('click', () => {
        prefs.controlsCorner = btn.getAttribute('data-corner');
        saveAndSync(true);
        applyPreferences(true);
      });
    });

    studio.querySelectorAll('[data-hero-swap]').forEach((btn) => {
      btn.addEventListener('click', () => {
        prefs.heroSwap = btn.getAttribute('data-hero-swap') === 'true';
        saveAndSync(true);
        applyPreferences(true);
      });
    });

    studio.querySelector('#layoutResetBtn')?.addEventListener('click', () => {
      prefs = {
        ...createDefaultPrefs(),
        updatedAt: new Date().toISOString(),
      };
      saveAndSync(true);
      applyPreferences(true);
    });

    studio.querySelector('#layoutDoneBtn')?.addEventListener('click', () => {
      setEditing(false);
    });
  }

  function syncStudioButtons() {
    studio.querySelectorAll('[data-dock]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-dock') === (prefs.dock || defaultDock));
    });
    studio.querySelectorAll('[data-corner]').forEach((btn) => {
      btn.classList.toggle(
        'is-active',
        btn.getAttribute('data-corner') === (prefs.controlsCorner || defaultCorner)
      );
    });
    studio.querySelectorAll('[data-hero-swap]').forEach((btn) => {
      const target = btn.getAttribute('data-hero-swap') === 'true';
      btn.classList.toggle('is-active', Boolean(prefs.heroSwap) === target);
    });
  }

  function setEditing(next) {
    editing = Boolean(next);
    document.body.classList.toggle('is-layout-editing', editing);
    toggleBtn?.classList.toggle('is-active', editing);
    toggleBtn?.setAttribute('aria-pressed', String(editing));
    if (editing) {
      attachWidgetToolbars();
      renderStudioContents();
      syncStudioButtons();
      studio.classList.remove('hidden');
      applyStudioPosition();
    } else {
      studio.classList.add('hidden');
      document.querySelectorAll('.layout-drag-ghost, .layout-drop-indicator').forEach((n) => n.remove());
    }
    updateZoneStates();
    if (typeof onLayoutChange === 'function') onLayoutChange(prefs);
  }

  function applyCloudSnapshot(serverLayout) {
    if (!serverLayout || typeof serverLayout !== 'object') return false;
    const srvTs = Date.parse(serverLayout.updatedAt || 0) || 0;
    const curTs = Date.parse(prefs.updatedAt || 0) || 0;
    if (curTs && srvTs && srvTs <= curTs) return false;
    prefs = {
      dock: typeof serverLayout.dock === 'string' ? serverLayout.dock : defaultDock,
      controlsCorner:
        typeof serverLayout.controlsCorner === 'string' ? serverLayout.controlsCorner : defaultCorner,
      zones:
        serverLayout.zones && typeof serverLayout.zones === 'object'
          ? {
              left: Array.isArray(serverLayout.zones.left) ? serverLayout.zones.left : [...defaultLeftOrder],
              right: Array.isArray(serverLayout.zones.right) ? serverLayout.zones.right : [...defaultRightOrder],
            }
          : { left: [...defaultLeftOrder], right: [...defaultRightOrder] },
      hidden: Array.isArray(serverLayout.hidden) ? serverLayout.hidden : [],
      heroSwap: serverLayout.heroSwap !== undefined ? Boolean(serverLayout.heroSwap) : false,
      studioPos: prefs.studioPos,
      widths: serverLayout.widths && typeof serverLayout.widths === 'object' ? serverLayout.widths : null,
      updatedAt: serverLayout.updatedAt || new Date().toISOString(),
    };
    writeLayoutPrefs(activeStorageKey, prefs);
    applyPreferences(true);
    return true;
  }

  async function loadFromCloud() {
    if (!activeCloudScope) return false;
    try {
      const uidQuery = activeCloudUserId ? `&userId=${encodeURIComponent(activeCloudUserId)}` : '';
      const resp = await fetch(
        `/api/layout?scope=${encodeURIComponent(activeCloudScope)}${uidQuery}`,
        { cache: 'no-store' }
      );
      if (!resp.ok) return false;
      const data = await resp.json();
      if (data.layout) {
        return applyCloudSnapshot(data.layout);
      }
    } catch {
      // Ignore offline fetch
    }
    return false;
  }

  async function setScope({
    storageKey: nextKey,
    cloudScope: nextCloudScope,
    cloudUserId: nextUid = '',
    serverLayout = undefined,
  }) {
    clearTimeout(cloudSaveTimer);
    activeStorageKey = nextKey;
    if (typeof nextCloudScope === 'string') activeCloudScope = nextCloudScope;
    activeCloudUserId = nextUid || '';
    prefs = readLayoutPrefs(activeStorageKey, createDefaultPrefs());
    applyPreferences(true);
    if (serverLayout) {
      applyCloudSnapshot(serverLayout);
    } else if (activeCloudScope) {
      await loadFromCloud();
    }
  }

  function setWidths(widths) {
    if (!widths || typeof widths !== 'object') return;
    prefs.widths = widths;
    saveAndSync(true);
    lastAppliedSig = computeLayoutSig();
  }

  toggleBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    setEditing(!editing);
  });

  attachWidgetToolbars();
  applyPreferences(true);
  if (activeCloudScope) loadFromCloud();

  return {
    setEditing,
    getPrefs: () => ({ ...prefs }),
    applyCloudSnapshot,
    loadFromCloud,
    setScope,
    setWidths,
    reset: () => {
      prefs = {
        ...createDefaultPrefs(),
        updatedAt: new Date().toISOString(),
      };
      saveAndSync(true);
      applyPreferences(true);
    },
  };
}
