const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

class TimelineStorage {
  constructor(filePath) {
    this.filePath = filePath;
    this.cloudDirty = false;
    this.data = {
      points: [],
      places: {},
      pins: [],
      users: {},
      hostUserId: '',
      trackingByUser: {},
      deletedUserIds: [],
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

  _getCloudConfig() {
    const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
    const token = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
    const key = (process.env.GEOTIMELINE_CLOUD_KEY || 'geotimeline:store:v1').trim();
    return url && token ? { url, token, key } : null;
  }

  hasCloudStore() {
    return Boolean(this._getCloudConfig());
  }

  isPersistentMode() {
    return !process.env.VERCEL || this.hasCloudStore();
  }

  async syncFromCloud() {
    const cfg = this._getCloudConfig();
    if (!cfg) return false;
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
        };
        this.cloudDirty = false;
        this._writeLocalDisk();
        return true;
      }
    } catch {
      // Ignore transient cloud sync errors
    }
    return false;
  }

  async flushToCloud() {
    const cfg = this._getCloudConfig();
    if (!cfg) {
      this.cloudDirty = false;
      return false;
    }
    try {
      const resp = await fetch(`${cfg.url}/set/${encodeURIComponent(cfg.key)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(this.data),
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
    return (
      (a.userId || '') === (b.userId || '') &&
      Math.abs(a.lat - b.lat) < 0.000001 &&
      Math.abs(a.lng - b.lng) < 0.000001 &&
      Math.abs(Date.parse(a.timestamp) - Date.parse(b.timestamp)) <= 8000
    );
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
    this._persist();
    return next;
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
    const record = {
      id,
      userCode,
      name: String(input.name || existing.name || 'User').trim().slice(0, 80),
      contact: String(input.contact ?? existing.contact ?? '').trim().slice(0, 120),
      avatarColor: String(input.avatarColor || existing.avatarColor || fallbackColor).slice(0, 140),
      trackingActive:
        input.trackingActive !== undefined
          ? Boolean(input.trackingActive)
          : existing.trackingActive !== undefined
            ? Boolean(existing.trackingActive)
            : true,
      createdAt: existing.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.data.users[id] = record;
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
      this._persist();
      return { deleted: true, removedPoints, removedPins };
    }
    return { deleted: false, removedPoints: 0, removedPins: 0 };
  }

  addPin(pin) {
    const record = {
      id: `pin_${crypto.randomUUID()}`,
      name: String(pin.name || 'Pinned Spot').trim().slice(0, 120),
      lat: Number(Number(pin.lat).toFixed(7)),
      lng: Number(Number(pin.lng).toFixed(7)),
      accuracy: pin.accuracy ?? null,
      altitude: pin.altitude ?? null,
      address: String(pin.address || '').trim().slice(0, 240),
      category: String(pin.category || 'pin').trim().slice(0, 40),
      userId: typeof pin.userId === 'string' ? pin.userId.trim().slice(0, 80) : '',
      userName: typeof pin.userName === 'string' ? pin.userName.trim().slice(0, 80) : '',
      timestamp: pin.timestamp || new Date().toISOString(),
    };
    this.data.pins.push(record);
    this._persist();
    return record;
  }

  deletePin(id) {
    const before = this.data.pins.length;
    this.data.pins = this.data.pins.filter((p) => p.id !== id);
    if (this.data.pins.length !== before) {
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
        this._persist();
      }
      return recentMatch;
    }

    const record = {
      ...point,
      id: point.id || `pt_${crypto.randomUUID()}`,
    };
    this.data.points.push(record);
    this._persist();
    return record;
  }

  persistNow() {
    this._persist();
  }

  addPointsBatch(points) {
    const added = points.map((pt) => ({
      ...pt,
      id: pt.id || `pt_${crypto.randomUUID()}`,
    }));
    this.data.points.push(...added);
    this._persist();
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
    this._persist();
    return this.data.places[placeKey];
  }

  deletePoint(id) {
    const before = this.data.points.length;
    this.data.points = this.data.points.filter((p) => p.id !== id);
    if (this.data.points.length !== before) {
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
    } else {
      this.data.points = this.data.points.filter((p) => !predicate(p));
    }
    const removed = before - this.data.points.length;
    if (removed > 0 || !predicate) {
      this._persist();
    }
    return removed;
  }
}

module.exports = { TimelineStorage };
