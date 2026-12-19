const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

class TimelineStorage {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.enableCloud = options.enableCloud !== false;
    this.cloudDirty = false;
    this.pgOps = [];
    this._pgAdapter = null;
    this._syncInFlight = null;
    this._lastCloudSyncAt = 0;
    this._lastCloudRev = '';
    this._lastDiskWriteAt = 0;
    this.data = {
      points: [],
      places: {},
      pins: [],
      users: {},
      hostUserId: '',
      trackingByUser: {},
      deletedUserIds: [],
      layouts: {},
    };
    this._ensureLoaded();
  }

  _ensureLoaded() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(this.filePath)) {
      this._persist();
      return;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = {
        points: Array.isArray(parsed.points) ? parsed.points : [],
        places: parsed.places && typeof parsed.places === 'object' ? parsed.places : {},
        pins: Array.isArray(parsed.pins) ? parsed.pins : [],
        users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
        hostUserId: typeof parsed.hostUserId === 'string' ? parsed.hostUserId : '',
        trackingByUser:
          parsed.trackingByUser && typeof parsed.trackingByUser === 'object' ? parsed.trackingByUser : {},
        deletedUserIds: Array.isArray(parsed.deletedUserIds) ? parsed.deletedUserIds : [],
        layouts: parsed.layouts && typeof parsed.layouts === 'object' ? parsed.layouts : {},
      };
      const seenCodes = new Set();
      for (const u of Object.values(this.data.users)) {
        if (!u.userCode && u.id) {
          let code = `BA-${String(u.id).replace(/^usr_/i, '').slice(0, 6).toUpperCase()}`;
          while (seenCodes.has(code)) {
            code = `BA-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
          }
          u.userCode = code;
        }
        if (u.userCode) seenCodes.add(u.userCode);
      }
      this._deduplicatePoints();
    } catch {
      this.data = {
        points: [],
        places: {},
        pins: [],
        users: {},
        hostUserId: '',
        trackingByUser: {},
        deletedUserIds: [],
      };
    }
  }

  _getPgConnectionString() {
    if (!this.enableCloud) return '';
    return (process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim();
  }

  _getPgAdapter() {
    const connStr = this._getPgConnectionString();
    if (!connStr) return null;
    if (!this._pgAdapter || this._pgAdapter.connectionString !== connStr) {
      const { PgTimelineAdapter } = require('./pgStore');
      this._pgAdapter = new PgTimelineAdapter(connStr);
    }
    return this._pgAdapter;
  }

  _getCloudConfig() {
    if (!this.enableCloud) return null;
    const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
    const token = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
    const key = (process.env.GEOTIMELINE_CLOUD_KEY || 'geotimeline:store:v1').trim();
    return url && token ? { url, token, key } : null;
  }

  hasCloudStore() {
    return Boolean(this._getPgConnectionString() || this._getCloudConfig());
  }

  isPersistentMode() {
    return !process.env.VERCEL || this.hasCloudStore();
  }

  async syncFromCloud(force = false) {
    const pg = this._getPgAdapter();
    const cfg = pg ? null : this._getCloudConfig();
    if (!pg && !cfg) return false;

    const now = Date.now();
    const minCooldownMs = pg ? (process.env.VERCEL ? 700 : 2500) : (process.env.VERCEL ? 2500 : 12000);
    if (!force && !this.cloudDirty && this._lastCloudSyncAt > 0 && now - this._lastCloudSyncAt < minCooldownMs) {
      return true;
    }

    if (this._syncInFlight) {
      return this._syncInFlight;
    }

    this._syncInFlight = (async () => {
      if (pg) {
        try {
          if (!force && !this.cloudDirty && this._lastCloudRev) {
            const remoteRev = await pg.getStoreRev();
            if (remoteRev && remoteRev === this._lastCloudRev) {
              this._lastCloudSyncAt = Date.now();
              return true;
            }
          }
          const loaded = await pg.loadAllData();
          this._lastCloudRev = loaded.storeRev || '';
          delete loaded.storeRev;
          this.data = loaded;
          this.pgOps = [];
          this.cloudDirty = false;
          this._lastCloudSyncAt = Date.now();
          if (!process.env.VERCEL && Date.now() - this._lastDiskWriteAt > 5000) {
            this._writeLocalDisk();
          }
          return true;
        } catch (err) {
          console.error('[Storage PG sync error]', err.message);
          return false;
        }
      }

      try {
        const resp = await fetch(`${cfg.url}/get/${encodeURIComponent(cfg.key)}`, {
          headers: { Authorization: `Bearer ${cfg.token}` },
        });
        if (!resp.ok) return false;
        const body = await resp.json();
        if (!body || !body.result) return false;
        const parsed = typeof body.result === 'string' ? JSON.parse(body.result) : body.result;
        if (parsed && typeof parsed === 'object') {
          this.data = {
            points: Array.isArray(parsed.points) ? parsed.points : [],
            places: parsed.places && typeof parsed.places === 'object' ? parsed.places : {},
            pins: Array.isArray(parsed.pins) ? parsed.pins : [],
            users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
            hostUserId: typeof parsed.hostUserId === 'string' ? parsed.hostUserId : '',
            trackingByUser:
              parsed.trackingByUser && typeof parsed.trackingByUser === 'object' ? parsed.trackingByUser : {},
            deletedUserIds: Array.isArray(parsed.deletedUserIds) ? parsed.deletedUserIds : [],
            layouts: parsed.layouts && typeof parsed.layouts === 'object' ? parsed.layouts : {},
          };
          this.cloudDirty = false;
          this._lastCloudSyncAt = Date.now();
          if (!process.env.VERCEL && Date.now() - this._lastDiskWriteAt > 5000) {
            this._writeLocalDisk();
          }
          return true;
        }
      } catch {
        // Ignore transient cloud sync errors
      }
      return false;
    })();

    try {
      return await this._syncInFlight;
    } finally {
      this._syncInFlight = null;
    }
  }

  async seedCloudIfEmpty(localSnapshot) {
    const pg = this._getPgAdapter();
    if (!pg || !localSnapshot) return false;
    await pg.ensureSchema();
    const remote = await pg.loadAllData();
    const hasRemote =
      Object.keys(remote.users || {}).length > 0 ||
      (remote.points || []).length > 0 ||
      (remote.pins || []).length > 0;
    if (hasRemote) {
      this.data = remote;
      this.pgOps = [];
      this.cloudDirty = false;
      this._writeLocalDisk();
      return false;
    }

    const ops = [];
    for (const u of Object.values(localSnapshot.users || {})) {
      ops.push({ type: 'upsertUser', user: u });
    }
    for (const pin of localSnapshot.pins || []) {
      ops.push({ type: 'addPin', pin });
    }
    for (const pt of localSnapshot.points || []) {
      ops.push({ type: 'upsertPoint', point: pt });
    }
    for (const [placeKey, place] of Object.entries(localSnapshot.places || {})) {
      ops.push({ type: 'upsertPlace', placeKey, place });
    }
    if (localSnapshot.hostUserId) {
      ops.push({ type: 'setHostUser' });
    }
    if (ops.length > 0) {
      await pg.flushOps(ops, {
        hostUserId: localSnapshot.hostUserId || '',
        deletedUserIds: localSnapshot.deletedUserIds || [],
        trackingByUser: localSnapshot.trackingByUser || {},
      });
    }
    await this.syncFromCloud();
    return true;
  }

  async flushToCloud() {
    const pg = this._getPgAdapter();
    if (pg) {
      if (this.pgOps.length === 0) {
        this.cloudDirty = false;
        return true;
      }
      const ops = this.pgOps.splice(0, this.pgOps.length);
      try {
        const rev = await pg.flushOps(ops, {
          hostUserId: this.data.hostUserId || '',
          deletedUserIds: this.data.deletedUserIds || [],
          trackingByUser: this.data.trackingByUser || {},
        });
        if (rev) {
          this._lastCloudRev = rev;
        }
        this.cloudDirty = this.pgOps.length > 0;
        this._lastCloudSyncAt = Date.now();
        return true;
      } catch (err) {
        this.pgOps.unshift(...ops);
        console.error('[Storage PG flush error]', err.message);
        return false;
      }
    }

    const cfg = this._getCloudConfig();
    if (!cfg) {
      this.cloudDirty = false;
      return false;
    }
    try {
      const resp = await fetch(`${cfg.url}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(['SET', cfg.key, JSON.stringify(this.data)]),
      });
      if (resp.ok) {
        this.cloudDirty = false;
        return true;
      }
    } catch {
      // Ignore transient cloud flush errors
    }
    return false;
  }

  _writeLocalDisk() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this._lastDiskWriteAt = Date.now();
    const content = JSON.stringify(this.data, null, 2);
    const tmpPath = `${this.filePath}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf8');
    try {
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        fs.writeFileSync(this.filePath, content, 'utf8');
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup failure
        }
        return;
      }
      throw err;
    }
  }

  _isSameSpot(a, b) {
    if ((a.userId || '') !== (b.userId || '')) return false;
    if (Math.abs(a.lat - b.lat) >= 0.000001 || Math.abs(a.lng - b.lng) >= 0.000001) return false;
    const hasInterval = Boolean(a.exactTick || b.exactTick || a.intervalSec || b.intervalSec);
    const intervalMs = Number(b.intervalSec || a.intervalSec || 5) * 1000;
    const dedupWindowMs = hasInterval
      ? Math.max(700, Math.min(8000, intervalMs - 250))
      : 8000;
    return Math.abs(Date.parse(a.timestamp) - Date.parse(b.timestamp)) <= dedupWindowMs;
  }

  _mergeMetadata(target, source) {
    let changed = false;
    if (!target.address && source.address) {
      target.address = source.address;
      changed = true;
    }
    if ((!target.altitude || Number(target.altitude) <= 0) && source.altitude && Number(source.altitude) > 0) {
      target.altitude = source.altitude;
      changed = true;
    }
    if (
      source.accuracy !== null &&
      source.accuracy !== undefined &&
      (target.accuracy === null || target.accuracy === undefined || source.accuracy < target.accuracy)
    ) {
      target.accuracy = source.accuracy;
      changed = true;
    }
    return changed;
  }

  _deduplicatePoints() {
    if (this.data.points.length < 2) return;
    const deduped = [];
    let removed = false;
    for (const pt of this.data.points) {
      const match = deduped.slice(-5).find((existing) => this._isSameSpot(existing, pt));
      if (match) {
        this._mergeMetadata(match, pt);
        removed = true;
      } else {
        deduped.push(pt);
      }
    }
    if (removed) {
      this.data.points = deduped;
      this._persist();
    }
  }

  _persist() {
    this.cloudDirty = true;
    this._writeLocalDisk();
  }

  getPoints() {
    return this.data.points;
  }

  getPlaces() {
    return this.data.places;
  }

  getPins() {
    return this.data.pins;
  }

  getUsers() {
    return this.data.users;
  }

  getUser(id) {
    return this.data.users[id] || null;
  }

  findUserByIdentifier(identifier) {
    const clean = typeof identifier === 'string' ? identifier.trim() : '';
    if (!clean) return null;
    if (this.data.users[clean]) return this.data.users[clean];
    const upper = clean.toUpperCase();
    const withBa = upper.startsWith('BA-') || upper.startsWith('GT-') ? upper : `BA-${upper}`;
    const withGt = upper.startsWith('GT-') || upper.startsWith('BA-') ? upper : `GT-${upper}`;
    for (const user of Object.values(this.data.users)) {
      if (user.id.toLowerCase() === clean.toLowerCase()) return user;
      if (
        user.userCode &&
        (user.userCode.toUpperCase() === upper ||
          user.userCode.toUpperCase() === withBa ||
          user.userCode.toUpperCase() === withGt)
      ) {
        return user;
      }
    }
    return null;
  }

  getHostUserId() {
    return this.data.hostUserId || '';
  }

  setHostUserId(userId) {
    const clean = typeof userId === 'string' ? userId.trim().slice(0, 80) : '';
    if (this.data.hostUserId === clean) return;
    this.data.hostUserId = clean;
    this.pgOps.push({ type: 'setHostUser' });
    this._persist();
  }

  isUserTrackingActive(userId) {
    const clean = typeof userId === 'string' ? userId.trim() : '';
    if (!clean) return true;
    const user = this.data.users[clean];
    if (user && typeof user.trackingActive === 'boolean') {
      return user.trackingActive;
    }
    if (this.data.trackingByUser && typeof this.data.trackingByUser[clean] === 'boolean') {
      return this.data.trackingByUser[clean];
    }
    return true;
  }

  setUserTrackingActive(userId, active) {
    const clean = typeof userId === 'string' ? userId.trim().slice(0, 80) : '';
    const next = Boolean(active);
    if (!clean) return next;
    if (!this.data.trackingByUser || typeof this.data.trackingByUser !== 'object') {
      this.data.trackingByUser = {};
    }
    this.data.trackingByUser[clean] = next;
    if (this.data.users[clean]) {
      this.data.users[clean].trackingActive = next;
      this.data.users[clean].updatedAt = new Date().toISOString();
    }
    this.pgOps.push({ type: 'setTracking', userId: clean, active: next });
    this._persist();
    return next;
  }

  normalizeTrackIntervalSec(val, fallback = 5) {
    const n = Number(val);
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.min(3600, Math.max(1, Math.round(n)));
  }

  sanitizeUserSettings(input, existing = {}) {
    const base = existing && typeof existing === 'object' ? { ...existing } : {};
    if (!input || typeof input !== 'object') return base;
    if (input.mapLayer !== undefined) {
      const layer = String(input.mapLayer || '').trim().slice(0, 40);
      if (['google_streets', 'google_hybrid', 'google_satellite', 'google_terrain', 'osm'].includes(layer)) {
        base.mapLayer = layer;
      }
    }
    if (input.toastsEnabled !== undefined) {
      base.toastsEnabled = Boolean(input.toastsEnabled);
    }
    if (input.theme !== undefined && ['dark', 'light'].includes(String(input.theme))) {
      base.theme = String(input.theme);
    }
    return base;
  }

  getUserTrackingState(userId) {
    const clean = typeof userId === 'string' ? userId.trim() : '';
    const user = clean ? this.data.users[clean] : null;
    const active = this.isUserTrackingActive(clean);
    const trackIntervalSec = this.normalizeTrackIntervalSec(user?.trackIntervalSec, 5);
    const settings = this.sanitizeUserSettings(null, user?.settings || {});
    return { active, trackIntervalSec, settings, user };
  }

  updateUserSettings(userId, updates = {}) {
    const clean = typeof userId === 'string' ? userId.trim().slice(0, 80) : '';
    if (!clean) return null;
    const existing = this.data.users[clean];
    const nextInterval =
      updates.trackIntervalSec !== undefined
        ? this.normalizeTrackIntervalSec(updates.trackIntervalSec, existing?.trackIntervalSec || 5)
        : existing?.trackIntervalSec || 5;
    const nextSettings = this.sanitizeUserSettings(updates.settings, existing?.settings || {});
    const nextActive =
      updates.trackingActive !== undefined
        ? Boolean(updates.trackingActive)
        : existing?.trackingActive !== undefined
          ? Boolean(existing.trackingActive)
          : this.isUserTrackingActive(clean);

    if (!existing) {
      return this.upsertUser({
        id: clean,
        userCode: clean === 'local_host' ? 'HOST' : undefined,
        name:
          typeof updates.name === 'string' && updates.name.trim().length >= 3
            ? updates.name.trim().slice(0, 15)
            : clean === 'local_host'
              ? 'Host Device'
              : 'User',
        contact: typeof updates.contact === 'string' ? updates.contact : '',
        trackingActive: nextActive,
        trackIntervalSec: nextInterval,
        settings: nextSettings,
      });
    }

    if (typeof updates.name === 'string' && updates.name.trim().length >= 3) {
      existing.name = updates.name.trim().slice(0, 15);
    }
    if (typeof updates.contact === 'string') {
      existing.contact = updates.contact.trim().slice(0, 120);
    }
    if (typeof updates.avatarColor === 'string' && updates.avatarColor.trim()) {
      existing.avatarColor = updates.avatarColor.trim().slice(0, 140);
    }
    existing.trackingActive = nextActive;
    existing.trackIntervalSec = nextInterval;
    existing.settings = nextSettings;
    existing.updatedAt = new Date().toISOString();

    if (!this.data.trackingByUser || typeof this.data.trackingByUser !== 'object') {
      this.data.trackingByUser = {};
    }
    this.data.trackingByUser[clean] = nextActive;
    this.pgOps.push({ type: 'upsertUser', user: existing });
    if (updates.trackingActive !== undefined) {
      this.pgOps.push({ type: 'setTracking', userId: clean, active: nextActive });
    }
    this._persist();
    return existing;
  }

  isUserDeleted(userId) {
    const clean = typeof userId === 'string' ? userId.trim() : '';
    if (!clean || !Array.isArray(this.data.deletedUserIds)) return false;
    return this.data.deletedUserIds.includes(clean);
  }

  upsertUser(input) {
    const id =
      typeof input.id === 'string' && input.id.trim()
        ? input.id.trim().slice(0, 80)
        : `usr_${crypto.randomUUID()}`;
    if (Array.isArray(this.data.deletedUserIds)) {
      this.data.deletedUserIds = this.data.deletedUserIds.filter((uid) => uid !== id);
    }
    const existing = this.data.users[id] || {};
    const palette = ['#2563eb', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4'];
    const fallbackColor = palette[Object.keys(this.data.users).length % palette.length];
    const usedCodes = new Set(
      Object.values(this.data.users)
        .filter((u) => u.id !== id && u.userCode)
        .map((u) => u.userCode)
    );
    const requestedCode =
      typeof input.userCode === 'string' && /^(BA|GT)-[A-Z0-9]{4,12}$/i.test(input.userCode.trim())
        ? input.userCode.trim().toUpperCase()
        : '';
    let userCode =
      existing.userCode || requestedCode || `BA-${id.replace(/^usr_/i, '').slice(0, 6).toUpperCase()}`;
    while (usedCodes.has(userCode)) {
      userCode = `BA-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    }
    const trackIntervalSec = this.normalizeTrackIntervalSec(
      input.trackIntervalSec !== undefined ? input.trackIntervalSec : existing.trackIntervalSec,
      5
    );
    const settings = this.sanitizeUserSettings(input.settings, existing.settings || {});
    const record = {
      id,
      userCode,
      name: String(input.name || existing.name || 'User').trim().slice(0, 15),
      contact: String(input.contact ?? existing.contact ?? '').trim().slice(0, 120),
      avatarColor: String(input.avatarColor || existing.avatarColor || fallbackColor).slice(0, 140),
      trackingActive:
        input.trackingActive !== undefined
          ? Boolean(input.trackingActive)
          : existing.trackingActive !== undefined
            ? Boolean(existing.trackingActive)
            : true,
      trackIntervalSec,
      settings,
      createdAt: existing.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.data.users[id] = record;
    this.pgOps.push({ type: 'upsertUser', user: record }, { type: 'setDeletedUsers' });
    this._persist();
    return record;
  }

  deleteUser(userId) {
    const hadUser = Boolean(this.data.users[userId]);
    if (hadUser) {
      delete this.data.users[userId];
    }
    if (!Array.isArray(this.data.deletedUserIds)) {
      this.data.deletedUserIds = [];
    }
    if (userId && userId !== 'local_host' && !this.data.deletedUserIds.includes(userId)) {
      this.data.deletedUserIds.push(userId);
      if (this.data.deletedUserIds.length > 500) {
        this.data.deletedUserIds = this.data.deletedUserIds.slice(-500);
      }
    }
    if (this.data.hostUserId === userId) {
      this.data.hostUserId = '';
    }
    if (this.data.trackingByUser && Object.prototype.hasOwnProperty.call(this.data.trackingByUser, userId)) {
      delete this.data.trackingByUser[userId];
    }
    const beforePts = this.data.points.length;
    const beforePins = this.data.pins.length;
    this.data.points = this.data.points.filter((p) => (p.userId || 'local_host') !== userId);
    this.data.pins = this.data.pins.filter((p) => (p.userId || 'local_host') !== userId);
    const removedPoints = beforePts - this.data.points.length;
    const removedPins = beforePins - this.data.pins.length;
    if (hadUser || removedPoints > 0 || removedPins > 0) {
      this.pgOps.push({ type: 'deleteUser', userId });
      this._persist();
      return { deleted: true, removedPoints, removedPins };
    }
    return { deleted: false, removedPoints: 0, removedPins: 0 };
  }

  addPin(pin) {
    const cleanId =
      typeof pin.id === 'string' && pin.id.trim() ? pin.id.trim().slice(0, 80) : '';
    if (cleanId) {
      const existingById = this.data.pins.find((p) => p.id === cleanId);
      if (existingById) return existingById;
    }
    const cleanName = String(pin.name || 'Pinned Spot').trim().slice(0, 120);
    const cleanLat = Number(Number(pin.lat).toFixed(7));
    const cleanLng = Number(Number(pin.lng).toFixed(7));
    const cleanUserId = typeof pin.userId === 'string' ? pin.userId.trim().slice(0, 80) : '';
    const dupPin = this.data.pins.find(
      (p) =>
        (p.userId || '') === cleanUserId &&
        p.name === cleanName &&
        Math.abs(p.lat - cleanLat) < 0.000001 &&
        Math.abs(p.lng - cleanLng) < 0.000001
    );
    if (dupPin) return dupPin;

    const record = {
      id: cleanId || `pin_${crypto.randomUUID()}`,
      name: cleanName,
      lat: cleanLat,
      lng: cleanLng,
      accuracy: pin.accuracy ?? null,
      altitude: pin.altitude ?? null,
      address: String(pin.address || '').trim().slice(0, 240),
      category: String(pin.category || 'pin').trim().slice(0, 40),
      userId: cleanUserId,
      userName: typeof pin.userName === 'string' ? pin.userName.trim().slice(0, 80) : '',
      timestamp: pin.timestamp || new Date().toISOString(),
    };
    this.data.pins.push(record);
    this.pgOps.push({ type: 'addPin', pin: record });
    this._persist();
    return record;
  }

  deletePin(id) {
    const before = this.data.pins.length;
    this.data.pins = this.data.pins.filter((p) => p.id !== id);
    if (this.data.pins.length !== before) {
      this.pgOps.push({ type: 'deletePin', id });
      this._persist();
      return true;
    }
    return false;
  }

  addPoint(point) {
    const recentMatch = this.data.points
      .slice(-5)
      .find((existing) => this._isSameSpot(existing, point));
    if (recentMatch) {
      if (this._mergeMetadata(recentMatch, point)) {
        this.pgOps.push({ type: 'upsertPoint', point: recentMatch });
        this._persist();
      }
      return recentMatch;
    }

    const record = {
      ...point,
      id: point.id || `pt_${crypto.randomUUID()}`,
    };
    this.data.points.push(record);
    this.pgOps.push({ type: 'upsertPoint', point: record });
    this._persist();
    return record;
  }

  markPointUpdated(point) {
    if (point?.id) {
      this.pgOps.push({ type: 'upsertPoint', point });
    }
  }

  markPinUpdated(pin) {
    if (pin?.id) {
      this.pgOps.push({ type: 'addPin', pin });
    }
  }

  persistNow() {
    this._persist();
  }

  addPointsBatch(points) {
    const existingIds = new Set(this.data.points.map((p) => p.id).filter(Boolean));
    const added = [];
    for (const pt of points) {
      const pid = typeof pt.id === 'string' && pt.id.trim() ? pt.id.trim().slice(0, 80) : '';
      if (pid && existingIds.has(pid)) continue;
      const dupSpot = this.data.points.some((existing) => this._isSameSpot(existing, pt));
      if (dupSpot) continue;
      const record = {
        ...pt,
        id: pid || `pt_${crypto.randomUUID()}`,
      };
      existingIds.add(record.id);
      this.data.points.push(record);
      this.pgOps.push({ type: 'upsertPoint', point: record });
      added.push(record);
    }
    if (added.length > 0) {
      this._persist();
    }
    return added;
  }

  updatePlace(placeKey, updates) {
    const existing = this.data.places[placeKey] || {};
    this.data.places[placeKey] = {
      ...existing,
      ...(typeof updates.label === 'string' ? { label: updates.label.trim().slice(0, 120) } : {}),
      ...(typeof updates.category === 'string'
        ? { category: updates.category.trim().slice(0, 40) }
        : {}),
      ...(typeof updates.address === 'string'
        ? { address: updates.address.trim().slice(0, 240) }
        : {}),
      ...(typeof updates.notes === 'string' ? { notes: updates.notes.trim().slice(0, 500) } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.pgOps.push({ type: 'upsertPlace', placeKey, place: this.data.places[placeKey] });
    this._persist();
    return this.data.places[placeKey];
  }

  deletePoint(id) {
    const before = this.data.points.length;
    this.data.points = this.data.points.filter((p) => p.id !== id);
    if (this.data.points.length !== before) {
      this.pgOps.push({ type: 'deletePoint', id });
      this._persist();
      return true;
    }
    return false;
  }

  clearPoints(predicate = null) {
    const before = this.data.points.length;
    if (!predicate) {
      this.data.points = [];
      this.data.places = {};
      this.pgOps.push({ type: 'deletePointsMany', clearAll: true });
      this._persist();
      return before;
    }
    const removedIds = this.data.points.filter(predicate).map((p) => p.id);
    this.data.points = this.data.points.filter((p) => !predicate(p));
    const removed = before - this.data.points.length;
    if (removed > 0) {
      this.pgOps.push({ type: 'deletePointsMany', ids: removedIds });
      this._persist();
    }
    return removed;
  }

  _normalizeLayoutScope(scope = 'tracker', userId = '') {
    const cleanScope = ['tracker', 'admin', 'landing'].includes(scope) ? scope : 'tracker';
    if (cleanScope === 'tracker' && typeof userId === 'string' && userId.trim()) {
      return `tracker:${userId.trim().slice(0, 80)}`;
    }
    return cleanScope;
  }

  getLayout(scope = 'tracker', userId = '') {
    const key = this._normalizeLayoutScope(scope, userId);
    const layouts = this.data.layouts || {};
    return layouts[key] || null;
  }

  setLayout(scope = 'tracker', layoutObj = {}, userId = '') {
    const key = this._normalizeLayoutScope(scope, userId);
    if (!this.data.layouts || typeof this.data.layouts !== 'object') {
      this.data.layouts = {};
    }
    const sanitized =
      layoutObj && typeof layoutObj === 'object'
        ? {
          ...layoutObj,
          updatedAt:
            typeof layoutObj.updatedAt === 'string' && layoutObj.updatedAt
              ? layoutObj.updatedAt
              : new Date().toISOString(),
        }
        : null;
    this.data.layouts[key] = sanitized;
    this.pgOps.push({ type: 'setLayout', scope: key, layout: sanitized });
    this._persist();
    return sanitized;
  }
}

module.exports = { TimelineStorage };
