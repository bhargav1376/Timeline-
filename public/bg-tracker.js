const DB_NAME = 'geotimeline-bg-db';
const STORE_NAME = 'pendingPoints';

function openQueueDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'qid', autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function queuePendingPoint(point) {
  try {
    const db = await openQueueDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).add({ ...point, queuedAt: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    if ('serviceWorker' in navigator && 'SyncManager' in window) {
      const reg = await navigator.serviceWorker.ready;
      await reg.sync.register('geotimeline-sync-points').catch(() => {});
    }
  } catch {
    // Ignore storage quota errors
  }
}

export async function flushPendingPoints() {
  try {
    const db = await openQueueDb();
    const items = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    if (items.length === 0) {
      db.close();
      return 0;
    }

    const payload = items.map(({ qid, queuedAt, ...pt }) => pt);
    const resp = await fetch('/api/points/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ points: payload }),
    });
    if (!resp.ok) {
      db.close();
      return 0;
    }

    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const item of items) store.delete(item.qid);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return items.length;
  } catch {
    return 0;
  }
}

export function sendBeaconPoint(point) {
  if (!point || !Number.isFinite(Number(point.lat)) || !Number.isFinite(Number(point.lng))) return;
  if (typeof navigator.sendBeacon !== 'function') return;
  try {
    const blob = new Blob([JSON.stringify(point)], { type: 'application/json' });
    navigator.sendBeacon('/api/points', blob);
  } catch {
    // Ignore beacon error
  }
}

export function initBackgroundResilience({ getLatestPoint, onResumeTick } = {}) {
  let wakeLock = null;

  const acquireWakeLock = async () => {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      if (!wakeLock || wakeLock.released) {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch {
      // Wake lock requires user/browser policy permission
    }
  };

  acquireWakeLock();

  const onUserActivation = () => {
    acquireWakeLock();
  };
  window.addEventListener('pointerdown', onUserActivation, { passive: true });
  window.addEventListener('keydown', onUserActivation, { passive: true });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.ready
      .then((reg) => {
        if ('periodicSync' in reg) {
          return reg.periodicSync.register('geotimeline-bg-sync', { minInterval: 15 * 60 * 1000 }).catch(() => {});
        }
        return null;
      })
      .catch(() => {});

    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'GEOTIMELINE_BG_TICK') {
        flushPendingPoints();
        if (typeof onResumeTick === 'function') onResumeTick();
      }
    });
  }

  const triggerResume = () => {
    acquireWakeLock();
    flushPendingPoints();
    if (typeof onResumeTick === 'function') onResumeTick();
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      triggerResume();
    } else if (typeof getLatestPoint === 'function') {
      const pt = getLatestPoint();
      if (pt) sendBeaconPoint(pt);
    }
  });

  window.addEventListener('pageshow', triggerResume);
  window.addEventListener('focus', triggerResume);

  window.addEventListener('pagehide', () => {
    if (typeof getLatestPoint === 'function') {
      const pt = getLatestPoint();
      if (pt) sendBeaconPoint(pt);
    }
  });

  window.addEventListener('online', triggerResume);

  flushPendingPoints();
}
