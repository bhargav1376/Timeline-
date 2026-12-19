const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { URL } = require('node:url');

const { TimelineStorage } = require('./storage');
const {
  startWindowsLocationTracker,
  ensureOutputFiles,
  writeLatestJson,
  appendLogFiles,
  LATEST_FILE,
} = require('./liveTracker');
const {
  validatePoint,
  toDateKey,
  segmentTimeline,
  buildDayIndex,
  toGeoJSON,
  toGPX,
  toCSV,
  toExcelXml,
  toKML,
} = require('./timelineEngine');

function readEnvMap(envPath) {
  const result = {};
  if (!fs.existsSync(envPath)) return result;
  const lines = fs.readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function loadEnvFile(envPath) {
  const parsed = readEnvMap(envPath);
  for (const [key, val] of Object.entries(parsed)) {
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

const ENV_FILE_PATH = path.join(__dirname, '..', '.env');
loadEnvFile(ENV_FILE_PATH);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.apk': 'application/vnd.android.package-archive',
};

function sendCompressed(req, res, statusCode, headers, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
  if (buf.length >= 1024 && /\bgzip\b/i.test(acceptEnc)) {
    zlib.gzip(buf, { level: 6 }, (err, gz) => {
      if (err) {
        res.writeHead(statusCode, headers);
        res.end(buf);
        return;
      }
      res.writeHead(statusCode, {
        ...headers,
        'Content-Encoding': 'gzip',
        Vary: 'Accept-Encoding',
      });
      res.end(gz);
    });
    return;
  }
  res.writeHead(statusCode, headers);
  res.end(buf);
}

function sendJson(res, statusCode, payload, req = null) {
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token',
  };
  if (req && body.length >= 1024) {
    sendCompressed(req, res, statusCode, headers, body);
    return;
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

function isLoopbackRequest(req) {
  if (req.headers['x-forwarded-for']) return false;
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function buildDemoPoints(baseLat = 28.6139, baseLng = 77.209, targetDate = null) {
  const dateStr = targetDate || toDateKey(new Date().toISOString());
  const [y, m, d] = dateStr.split('-').map(Number);
  const startBase = new Date(y, m - 1, d, 9, 0, 0);

  const atMinutes = (mins) => new Date(startBase.getTime() + mins * 60000).toISOString();

  const rawWaypoints = [
    // Morning stay at Home
    { dLat: 0, dLng: 0, mins: 0, acc: 8, label: 'Home Base', cat: 'home' },
    { dLat: 0.00004, dLng: 0.00003, mins: 12, acc: 7, label: '', cat: '' },
    { dLat: -0.00002, dLng: 0.00005, mins: 25, acc: 9, label: '', cat: '' },
    // Walk to Cafe
    { dLat: 0.0012, dLng: 0.0014, mins: 30, acc: 10, label: '', cat: '' },
    { dLat: 0.0026, dLng: 0.0029, mins: 35, acc: 11, label: '', cat: '' },
    { dLat: 0.0041, dLng: 0.0044, mins: 41, acc: 9, label: '', cat: '' },
    // Coffee Stop
    { dLat: 0.0042, dLng: 0.0045, mins: 44, acc: 6, label: 'Morning Coffee Spot', cat: 'cafe' },
    { dLat: 0.00423, dLng: 0.00452, mins: 65, acc: 6, label: '', cat: '' },
    // Commute to Office / Studio
    { dLat: 0.0085, dLng: 0.0098, mins: 71, acc: 14, label: '', cat: '' },
    { dLat: 0.0145, dLng: 0.0162, mins: 77, acc: 12, label: '', cat: '' },
    { dLat: 0.0195, dLng: 0.0214, mins: 83, acc: 11, label: '', cat: '' },
    // Stay at Work / Studio
    { dLat: 0.0196, dLng: 0.0215, mins: 86, acc: 5, label: 'Work Studio', cat: 'work' },
    { dLat: 0.01962, dLng: 0.02151, mins: 210, acc: 6, label: '', cat: '' },
    // Evening Park Walk
    { dLat: 0.0142, dLng: 0.0128, mins: 222, acc: 10, label: '', cat: '' },
    { dLat: 0.0112, dLng: 0.0068, mins: 230, acc: 8, label: 'City Park', cat: 'park' },
    { dLat: 0.01124, dLng: 0.00683, mins: 255, acc: 7, label: '', cat: '' },
    // Return Home
    { dLat: 0.0052, dLng: 0.0031, mins: 263, acc: 11, label: '', cat: '' },
    { dLat: 0.00002, dLng: -0.00001, mins: 272, acc: 7, label: 'Home Base', cat: 'home' },
    { dLat: 0, dLng: 0, mins: 290, acc: 6, label: '', cat: '' },
  ];

  return rawWaypoints.map((w) => {
    const validated = validatePoint({
      lat: baseLat + w.dLat,
      lng: baseLng + w.dLng,
      accuracy: w.acc,
      timestamp: atMinutes(w.mins),
      source: 'simulated',
      label: w.label,
      category: w.cat,
    });
    return validated.point;
  });
}

function createAppHandler(options = {}) {
  const isVercel = Boolean(process.env.VERCEL);
  const port = options.port ?? Number(process.env.PORT || 3005);
  const publicDir = options.publicDir || path.join(__dirname, '..', 'public');
  const defaultDataFile = isVercel
    ? path.join('/tmp', 'geotimeline-data.json')
    : path.join(__dirname, '..', 'data', 'timeline.json');
  const dataFile = options.dataFile || process.env.DATA_FILE || defaultDataFile;
  const googleMapsApiKey = options.googleMapsApiKey ?? (process.env.GOOGLE_MAPS_API_KEY || '');
  const writeOutputFiles = options.writeOutputFiles ?? !isVercel;
  const disableExternalEnrich = options.disableExternalEnrich ?? false;
  const storage = new TimelineStorage(dataFile, {
    enableCloud: !options.dataFile && options.disableCloud !== true,
  });

  function getAdminCredentials() {
    const fileEnv =
      options.adminId === undefined || options.adminPassword === undefined
        ? readEnvMap(ENV_FILE_PATH)
        : {};
    const id = options.adminId ?? fileEnv.ADMIN_ID ?? process.env.ADMIN_ID ?? 'admin';
    const password =
      options.adminPassword ?? fileEnv.ADMIN_PASSWORD ?? process.env.ADMIN_PASSWORD ?? 'admin123';
    const secret = crypto
      .createHash('sha256')
      .update(`geotimeline:${id}:${password}:${fileEnv.ADMIN_SECRET || process.env.ADMIN_SECRET || 'local'}`)
      .digest('hex');
    return { id: String(id).trim(), password: String(password), secret };
  }

  function safeEquals(a, b) {
    const ba = Buffer.from(String(a), 'utf8');
    const bb = Buffer.from(String(b), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  }

  function createAdminToken(id) {
    const { secret } = getAdminCredentials();
    const payload = Buffer.from(
      JSON.stringify({ id, exp: Date.now() + 24 * 60 * 60 * 1000 })
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifyAdminRequest(req) {
    const { id: expectedId, secret } = getAdminCredentials();
    const authHeader = req.headers.authorization || '';
    const tokenHeader = req.headers['x-admin-token'] || '';
    const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : String(tokenHeader).trim();
    if (!rawToken || !rawToken.includes('.')) return null;
    const [payload, sig] = rawToken.split('.');
    const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    if (!safeEquals(sig, expectedSig)) return null;
    try {
      const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!decoded || decoded.id !== expectedId || Date.now() > Number(decoded.exp || 0)) return null;
      return decoded;
    } catch {
      return null;
    }
  }
  const elevationCache = new Map();
  const addressCache = new Map();

  for (const p of storage.getPoints()) {
    if (p.address) {
      addressCache.set(`${Number(p.lat).toFixed(4)},${Number(p.lng).toFixed(4)}`, p.address);
    }
    if (p.altitude && Number(p.altitude) > 0) {
      elevationCache.set(`${Number(p.lat).toFixed(3)},${Number(p.lng).toFixed(3)}`, Number(p.altitude));
    }
  }

  async function resolveElevation(lat, lng) {
    const cacheKey = `${Number(lat).toFixed(3)},${Number(lng).toFixed(3)}`;
    if (elevationCache.has(cacheKey)) return elevationCache.get(cacheKey);
    if (disableExternalEnrich) return null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 900);
      const resp = await fetch(
        `https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lng}`,
        { signal: controller.signal }
      );
      clearTimeout(timer);
      const data = await resp.json();
      const elev =
        Array.isArray(data.elevation) && Number.isFinite(Number(data.elevation[0]))
          ? Number(Number(data.elevation[0]).toFixed(1))
          : null;
      if (elev !== null) elevationCache.set(cacheKey, elev);
      return elev;
    } catch {
      return null;
    }
  }

  async function resolveAddress(lat, lng) {
    const cacheKey = `${Number(lat).toFixed(4)},${Number(lng).toFixed(4)}`;
    if (addressCache.has(cacheKey)) return addressCache.get(cacheKey);
    if (disableExternalEnrich) return '';
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1100);
      const resp = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}`,
        {
          headers: { 'User-Agent': 'GeoTimeline/1.0' },
          signal: controller.signal,
        }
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
      if (shortName) addressCache.set(cacheKey, shortName);
      return shortName;
    } catch {
      return '';
    }
  }

  async function enrichPoint(point) {
    if (!point) return point;
    const tasks = [];
    if (!point.address) {
      const addrKey = `${Number(point.lat).toFixed(4)},${Number(point.lng).toFixed(4)}`;
      if (addressCache.has(addrKey)) {
        point.address = addressCache.get(addrKey);
      } else {
        tasks.push(
          resolveAddress(point.lat, point.lng).then((addr) => {
            if (addr) point.address = addr;
          })
        );
      }
    } else {
      addressCache.set(`${Number(point.lat).toFixed(4)},${Number(point.lng).toFixed(4)}`, point.address);
    }
    if (!point.altitude || Number(point.altitude) <= 0) {
      const elevKey = `${Number(point.lat).toFixed(3)},${Number(point.lng).toFixed(3)}`;
      if (elevationCache.has(elevKey)) {
        point.altitude = elevationCache.get(elevKey);
      } else {
        tasks.push(
          resolveElevation(point.lat, point.lng).then((elev) => {
            if (elev !== null) point.altitude = elev;
          })
        );
      }
    }
    if (tasks.length > 0) {
      await Promise.race([
        Promise.all(tasks),
        new Promise((resolve) => setTimeout(resolve, 650)),
      ]);
    }
    return point;
  }

  function parseTzOffset(urlObj) {
    const raw = urlObj?.searchParams?.get('tzOffset');
    if (raw === null || raw === undefined || raw === '') return null;
    const num = Number(raw);
    if (!Number.isFinite(num) || num < -840 || num > 840) return null;
    return Math.round(num);
  }

  function buildAdminUsersList(targetUserId = null) {
    const registered = storage.getUsers();
    const allPoints = storage.getPoints();
    const allPins = storage.getPins();
    const matchesTarget = (uid) => !targetUserId || uid === targetUserId;

    const buckets = new Map();

    // Seed registered users
    for (const u of Object.values(registered)) {
      if (!matchesTarget(u.id)) continue;
      buckets.set(u.id, {
        ...u,
        points: [],
        pins: [],
      });
    }

    // Group points by userId (unattributed -> 'local_host')
    for (const pt of allPoints) {
      const uid = pt.userId || 'local_host';
      if (!matchesTarget(uid)) continue;
      if (!buckets.has(uid)) {
        buckets.set(uid, {
          id: uid,
          name: pt.userName || (uid === 'local_host' ? 'Host Device' : 'Guest User'),
          contact: '',
          avatarColor: uid === 'local_host' ? '#06b6d4' : '#3b82f6',
          createdAt: pt.timestamp,
          points: [],
          pins: [],
        });
      }
      buckets.get(uid).points.push(pt);
    }

    for (const pin of allPins) {
      const uid = pin.userId || 'local_host';
      if (!matchesTarget(uid)) continue;
      if (!buckets.has(uid)) {
        buckets.set(uid, {
          id: uid,
          name: pin.userName || (uid === 'local_host' ? 'Host Device' : 'Guest User'),
          contact: '',
          avatarColor: '#10b981',
          createdAt: pin.timestamp,
          points: [],
          pins: [],
        });
      }
      buckets.get(uid).pins.push(pin);
    }

    const users = [];
    for (const entry of buckets.values()) {
      const sortedPts = [...entry.points].sort(
        (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
      );
      const { summary } = segmentTimeline(sortedPts, storage.getPlaces());
      users.push({
        id: entry.id,
        userCode: entry.userCode || (entry.id === 'local_host' ? 'HOST' : `BA-${String(entry.id).replace(/^usr_/i, '').slice(0, 6).toUpperCase()}`),
        name: entry.name,
        contact: entry.contact || '',
        avatarColor: entry.avatarColor || '#2563eb',
        trackingActive: storage.isUserTrackingActive(entry.id),
        trackIntervalSec: storage.normalizeTrackIntervalSec(entry.trackIntervalSec, 5),
        settings: entry.settings && typeof entry.settings === 'object' ? entry.settings : {},
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt || entry.createdAt,
        pointCount: sortedPts.length,
        pinCount: entry.pins.length,
        totalDistanceMeters: summary.totalDistanceMeters,
        latestPoint: summary.latestPoint,
      });
    }

    return users.sort((a, b) => {
      const ta = a.latestPoint ? Date.parse(a.latestPoint.timestamp) : Date.parse(a.createdAt || 0);
      const tb = b.latestPoint ? Date.parse(b.latestPoint.timestamp) : Date.parse(b.createdAt || 0);
      return tb - ta;
    });
  }

  const handler = async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if ((reqUrl.pathname === '/api' || reqUrl.pathname === '/api/') && reqUrl.searchParams.has('__path')) {
      const subPath = String(reqUrl.searchParams.get('__path') || '').replace(/^\/+/, '');
      reqUrl.searchParams.delete('__path');
      reqUrl.pathname = `/api/${subPath}`;
    }
    const pathname = reqUrl.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token',
      });
      res.end();
      return;
    }

    const sendApi = async (statusCode, payload) => {
      if (storage.cloudDirty && storage.hasCloudStore()) {
        await storage.flushToCloud();
      }
      sendJson(res, statusCode, payload, req);
    };

    // API Routes
    if (pathname.startsWith('/api/')) {
      try {
        // Fast-path stateless auth/config routes without waiting on full DB table download
        if (req.method === 'POST' && pathname === '/api/admin/login') {
          const { id: expectedId, password: expectedPassword } = getAdminCredentials();
          const body = await readJsonBody(req);
          const id = typeof body.id === 'string' ? body.id.trim() : '';
          const password = typeof body.password === 'string' ? body.password : '';
          if (!safeEquals(id, expectedId) || !safeEquals(password, expectedPassword)) {
            sendJson(res, 401, { error: 'Invalid Access ID or Password.' });
            return;
          }
          const token = createAdminToken(expectedId);
          sendJson(res, 200, { token, adminId: expectedId });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/verify') {
          const session = verifyAdminRequest(req);
          if (!session) {
            sendJson(res, 401, { authenticated: false });
            return;
          }
          sendJson(res, 200, { authenticated: true, adminId: session.id });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/config') {
          sendJson(res, 200, {
            googleMapsApiKey,
            useGoogleJsSdk: process.env.USE_GOOGLE_JS_SDK === 'true',
            mapProvider: process.env.USE_GOOGLE_JS_SDK === 'true' && googleMapsApiKey ? 'google' : 'leaflet',
          });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/geocode') {
          const lat = Number(reqUrl.searchParams.get('lat'));
          const lng = Number(reqUrl.searchParams.get('lng'));
          if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
            sendJson(res, 400, { error: 'Valid lat and lng query parameters are required.' });
            return;
          }
          if (!googleMapsApiKey) {
            sendJson(res, 200, { address: '', provider: 'none' });
            return;
          }
          try {
            const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${encodeURIComponent(googleMapsApiKey)}`;
            const geoResp = await fetch(url);
            const geoData = await geoResp.json();
            if (geoData.status === 'OK' && Array.isArray(geoData.results) && geoData.results.length > 0) {
              const top = geoData.results[0];
              const streetComp = top.address_components?.find((c) =>
                c.types.includes('point_of_interest') || c.types.includes('establishment') || c.types.includes('route')
              );
              const areaComp = top.address_components?.find((c) =>
                c.types.includes('sublocality') || c.types.includes('locality')
              );
              const shortName = [streetComp?.short_name, areaComp?.short_name].filter(Boolean).join(', ');
              sendJson(res, 200, {
                provider: 'google',
                status: geoData.status,
                address: top.formatted_address || shortName,
                shortName: shortName || top.formatted_address || '',
              });
              return;
            }
            sendJson(res, 200, {
              provider: 'google',
              status: geoData.status || 'ZERO_RESULTS',
              address: '',
              errorMessage: geoData.error_message || '',
            });
          } catch {
            sendJson(res, 200, { provider: 'google', status: 'FETCH_ERROR', address: '' });
          }
          return;
        }

        if (req.method === 'GET' && pathname === '/api/elevation') {
          const lat = Number(reqUrl.searchParams.get('lat'));
          const lng = Number(reqUrl.searchParams.get('lng'));
          if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
            sendJson(res, 400, { error: 'Valid lat and lng query parameters are required.' });
            return;
          }
          const elev = await resolveElevation(lat, lng);
          sendJson(res, 200, { elevation: elev });
          return;
        }

        const isFastWrite =
          req.method === 'POST' &&
          (pathname === '/api/points' ||
            pathname === '/api/points/batch' ||
            pathname === '/api/pins' ||
            pathname === '/api/tracking' ||
            pathname === '/api/layout' ||
            pathname.endsWith('/settings'));
        if (storage.hasCloudStore() && (!isFastWrite || !storage._lastCloudSyncAt)) {
          await storage.syncFromCloud();
        }
        if (req.method === 'GET' && pathname === '/api/health') {
          await sendApi(200, {
            ok: true,
            pointCount: storage.getPoints().length,
            hostUserId: storage.getHostUserId() || null,
            googleMapsConfigured: Boolean(googleMapsApiKey),
            persistent: storage.isPersistentMode(),
            cloudStoreConfigured: storage.hasCloudStore(),
            timestamp: new Date().toISOString(),
          });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/latest') {
          let latest = null;
          if (writeOutputFiles && fs.existsSync(LATEST_FILE)) {
            try {
              latest = JSON.parse(fs.readFileSync(LATEST_FILE, 'utf8'));
            } catch {
              latest = null;
            }
          }
          if (!latest) {
            const pts = storage.getPoints();
            if (pts.length > 0) {
              latest = [...pts].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
            }
          }
          if (latest) {
            latest = { ...latest };
            await enrichPoint(latest);
          }
          sendJson(res, 200, { latest });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/layout') {
          const scope = reqUrl.searchParams.get('scope') || 'tracker';
          const userId = reqUrl.searchParams.get('userId') || '';
          await sendApi(200, {
            scope,
            userId,
            layout: storage.getLayout(scope, userId),
            persistent: storage.isPersistentMode(),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/layout') {
          const body = await readJsonBody(req);
          const scope = typeof body.scope === 'string' ? body.scope.trim() : 'tracker';
          const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
          if (scope === 'admin' && !verifyAdminRequest(req)) {
            sendJson(res, 401, { error: 'Admin authentication required.' });
            return;
          }
          const saved = storage.setLayout(scope, body.layout || {}, userId);
          await sendApi(200, { scope, userId, layout: saved, persistent: storage.isPersistentMode() });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/tracking') {
          const userId = reqUrl.searchParams.get('userId') || '';
          const state = storage.getUserTrackingState(userId);
          await sendApi(200, {
            userId,
            active: state.active,
            trackIntervalSec: state.trackIntervalSec,
            settings: state.settings,
            user: state.user
              ? {
                id: state.user.id,
                userCode: state.user.userCode,
                name: state.user.name,
                contact: state.user.contact || '',
                avatarColor: state.user.avatarColor || '#2563eb',
                trackingActive: state.active,
                trackIntervalSec: state.trackIntervalSec,
                settings: state.settings,
                updatedAt: state.user.updatedAt,
              }
              : null,
            persistent: storage.isPersistentMode(),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/tracking') {
          const body = await readJsonBody(req);
          const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
          if (!userId) {
            await sendApi(400, { error: 'userId is required.' });
            return;
          }
          const next = body.active !== undefined ? Boolean(body.active) : !storage.isUserTrackingActive(userId);
          const active = storage.setUserTrackingActive(userId, next);
          if (body.trackIntervalSec !== undefined) {
            storage.updateUserSettings(userId, { trackIntervalSec: body.trackIntervalSec });
          }
          const st = storage.getUserTrackingState(userId);
          await sendApi(200, {
            userId,
            active,
            trackIntervalSec: st.trackIntervalSec,
            settings: st.settings,
          });
          return;
        }

        if ((req.method === 'POST' || req.method === 'PATCH') && pathname.startsWith('/api/users/') && pathname.endsWith('/settings')) {
          const rawId = pathname.slice('/api/users/'.length, -'/settings'.length);
          const userId = decodeURIComponent(rawId);
          const existingUser = userId ? storage.findUserByIdentifier(userId) : null;
          if (!existingUser) {
            await sendApi(404, { error: 'User not found.' });
            return;
          }
          const body = await readJsonBody(req);
          const updated = storage.updateUserSettings(existingUser.id, {
            trackIntervalSec: body.trackIntervalSec,
            settings: body.settings,
            trackingActive: body.trackingActive,
          });
          await sendApi(200, {
            user: updated,
            trackIntervalSec: updated.trackIntervalSec,
            settings: updated.settings,
            persistent: storage.isPersistentMode(),
          });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/users') {
          const users = Object.values(storage.getUsers()).sort(
            (a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt)
          );
          await sendApi(200, { users });
          return;
        }

        if (req.method === 'GET' && pathname.startsWith('/api/users/')) {
          const userId = decodeURIComponent(pathname.slice('/api/users/'.length));
          const user = userId ? storage.findUserByIdentifier(userId) : null;
          if (!user) {
            await sendApi(404, {
              exists: false,
              deleted: storage.isUserDeleted(userId),
              persistent: storage.isPersistentMode(),
              error: 'User not found.',
            });
            return;
          }
          await sendApi(200, {
            exists: true,
            persistent: storage.isPersistentMode(),
            user,
            userLayout: storage.getLayout('tracker', user.id),
          });
          return;
        }

        if (req.method === 'DELETE' && pathname.startsWith('/api/users/')) {
          const rawId = decodeURIComponent(pathname.slice('/api/users/'.length));
          const existingUser = rawId ? storage.findUserByIdentifier(rawId) : null;
          const targetId = existingUser?.id || rawId;
          if (!targetId) {
            await sendApi(400, { error: 'User ID is required.' });
            return;
          }
          const result = storage.deleteUser(targetId);
          if (!result.deleted) {
            await sendApi(404, { error: 'User not found.', deleted: storage.isUserDeleted(targetId) });
            return;
          }
          if (writeOutputFiles) {
            ensureOutputFiles();
            const pinsFile = path.join(path.dirname(LATEST_FILE), 'pinned-locations.json');
            fs.writeFileSync(pinsFile, JSON.stringify(storage.getPins(), null, 2), 'utf8');
          }
          await sendApi(200, { userId: targetId, ...result });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/users/login') {
          const body = await readJsonBody(req);
          const identifier = typeof body.uniqueId === 'string' ? body.uniqueId : body.identifier;
          const user = storage.findUserByIdentifier(identifier);
          if (!user) {
            await sendApi(404, {
              exists: false,
              deleted: storage.isUserDeleted(identifier),
              persistent: storage.isPersistentMode(),
              error: 'Unique ID not found. Check your BA-XXXXXX or usr_... code.',
            });
            return;
          }
          if (isLoopbackRequest(req)) {
            storage.setHostUserId(user.id);
          }
          await sendApi(200, {
            exists: true,
            persistent: storage.isPersistentMode(),
            user,
            userLayout: storage.getLayout('tracker', user.id),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/users') {
          const body = await readJsonBody(req);
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          if (name.length < 3) {
            await sendApi(400, { error: 'Profile name must be at least 3 characters.' });
            return;
          }
          const user = storage.upsertUser({
            id: body.id,
            userCode: body.userCode,
            name,
            contact: body.contact,
            avatarColor: body.avatarColor,
            trackingActive: body.trackingActive,
            trackIntervalSec: body.trackIntervalSec,
            settings: body.settings,
          });
          if (isLoopbackRequest(req)) {
            storage.setHostUserId(user.id);
          }
          await sendApi(201, { user, persistent: storage.isPersistentMode() });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/users') {
          if (!verifyAdminRequest(req)) {
            await sendApi(401, { error: 'Admin authentication required.' });
            return;
          }
          const users = buildAdminUsersList();
          await sendApi(200, {
            users,
            persistent: storage.isPersistentMode(),
            cloudStoreConfigured: storage.hasCloudStore(),
          });
          return;
        }

        if (req.method === 'GET' && pathname.startsWith('/api/admin/users/') && pathname.endsWith('/timeline')) {
          if (!verifyAdminRequest(req)) {
            sendJson(res, 401, { error: 'Admin authentication required.' });
            return;
          }
          const rawId = pathname.slice('/api/admin/users/'.length, -'/timeline'.length);
          const userId = decodeURIComponent(rawId);
          const requestedDate = reqUrl.searchParams.get('date');
          const tzOffset = parseTzOffset(reqUrl);

          const userPoints = storage.getPoints().filter((p) => (p.userId || 'local_host') === userId);
          const userPins = storage
            .getPins()
            .filter((p) => (p.userId || 'local_host') === userId)
            .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
          let adminPinMutated = false;
          for (const pin of userPins) {
            if (!pin.address) {
              const addrKey = `${Number(pin.lat).toFixed(4)},${Number(pin.lng).toFixed(4)}`;
              const resolved = addressCache.get(addrKey) || (await resolveAddress(pin.lat, pin.lng));
              if (resolved) {
                pin.address = resolved;
                adminPinMutated = true;
              }
            }
          }
          if (adminPinMutated) storage.persistNow();
          const days = buildDayIndex(userPoints, tzOffset);
          const activeDate = requestedDate || (days.length > 0 ? days[0].date : toDateKey(new Date().toISOString(), tzOffset));
          const filteredPoints =
            activeDate === 'all'
              ? userPoints
              : userPoints.filter((p) => toDateKey(p.timestamp, tzOffset) === activeDate);

          const timeline = segmentTimeline(filteredPoints, storage.getPlaces());
          const users = buildAdminUsersList(userId);
          const userMeta = users[0] || null;

          await sendApi(200, {
            user: userMeta,
            date: activeDate,
            days,
            persistent: storage.isPersistentMode(),
            cloudStoreConfigured: storage.hasCloudStore(),
            deleted: storage.isUserDeleted(userId),
            points: [...filteredPoints].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)),
            pins: userPins,
            ...timeline,
          });
          return;
        }

        if (req.method === 'POST' && pathname.startsWith('/api/admin/users/') && pathname.endsWith('/tracking')) {
          if (!verifyAdminRequest(req)) {
            sendJson(res, 401, { error: 'Admin authentication required.' });
            return;
          }
          const rawId = pathname.slice('/api/admin/users/'.length, -'/tracking'.length);
          const userId = decodeURIComponent(rawId);
          const body = await readJsonBody(req);
          const next = body.active !== undefined ? Boolean(body.active) : !storage.isUserTrackingActive(userId);
          const active = storage.setUserTrackingActive(userId, next);
          if (body.trackIntervalSec !== undefined) {
            storage.updateUserSettings(userId, { trackIntervalSec: body.trackIntervalSec });
          }
          const st = storage.getUserTrackingState(userId);
          await sendApi(200, { userId, active, trackIntervalSec: st.trackIntervalSec, settings: st.settings });
          return;
        }

        if (
          (req.method === 'PATCH' || req.method === 'POST') &&
          pathname.startsWith('/api/admin/users/') &&
          (pathname.endsWith('/settings') || !pathname.slice('/api/admin/users/'.length).includes('/'))
        ) {
          if (!verifyAdminRequest(req)) {
            sendJson(res, 401, { error: 'Admin authentication required.' });
            return;
          }
          const suffix = pathname.endsWith('/settings') ? '/settings' : '';
          const rawId = suffix
            ? pathname.slice('/api/admin/users/'.length, -suffix.length)
            : pathname.slice('/api/admin/users/'.length);
          const userId = decodeURIComponent(rawId);
          if (!userId) {
            await sendApi(400, { error: 'User ID is required.' });
            return;
          }
          const body = await readJsonBody(req);
          if (typeof body.name === 'string' && body.name.trim().length > 0 && body.name.trim().length < 3) {
            await sendApi(400, { error: 'Profile name must be at least 3 characters.' });
            return;
          }
          const updated = storage.updateUserSettings(userId, {
            name: body.name,
            contact: body.contact,
            avatarColor: body.avatarColor,
            trackingActive: body.trackingActive,
            trackIntervalSec: body.trackIntervalSec,
            settings: body.settings,
          });
          const users = buildAdminUsersList(userId);
          await sendApi(200, {
            user: users[0] || updated,
            persistent: storage.isPersistentMode(),
          });
          return;
        }

        if (req.method === 'DELETE' && pathname.startsWith('/api/admin/users/')) {
          if (!verifyAdminRequest(req)) {
            await sendApi(401, { error: 'Admin authentication required.' });
            return;
          }
          const userId = decodeURIComponent(pathname.slice('/api/admin/users/'.length));
          if (!userId) {
            await sendApi(400, { error: 'User ID is required.' });
            return;
          }
          const result = storage.deleteUser(userId);
          if (!result.deleted) {
            await sendApi(404, { error: 'User not found.' });
            return;
          }
          if (writeOutputFiles) {
            ensureOutputFiles();
            const pinsFile = path.join(path.dirname(LATEST_FILE), 'pinned-locations.json');
            fs.writeFileSync(pinsFile, JSON.stringify(storage.getPins(), null, 2), 'utf8');
          }
          await sendApi(200, { userId, ...result });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/pins') {
          const userIdFilter = reqUrl.searchParams.get('userId');
          let pins = storage.getPins();
          if (userIdFilter) {
            pins = pins.filter((p) => (p.userId || 'local_host') === userIdFilter);
          }
          pins = [...pins].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
          sendJson(res, 200, { pins });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/pins') {
          const body = await readJsonBody(req);
          const lat = Number(body.lat);
          const lng = Number(body.lng);
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          if (!name) {
            sendJson(res, 400, { error: 'Location name is required.' });
            return;
          }
          if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
            sendJson(res, 400, { error: 'Valid lat and lng are required.' });
            return;
          }
          const addrKey = `${Number(lat).toFixed(4)},${Number(lng).toFixed(4)}`;
          let pinAddress = typeof body.address === 'string' ? body.address.trim() : '';
          if (!pinAddress) {
            pinAddress = addressCache.get(addrKey) || (await resolveAddress(lat, lng)) || '';
          }
          const pin = storage.addPin({
            id: typeof body.id === 'string' ? body.id : undefined,
            name,
            lat,
            lng,
            accuracy: Number.isFinite(Number(body.accuracy)) ? Number(body.accuracy) : null,
            altitude: Number.isFinite(Number(body.altitude)) ? Number(body.altitude) : null,
            address: pinAddress,
            category: typeof body.category === 'string' ? body.category : 'pin',
            userId: typeof body.userId === 'string' ? body.userId : '',
            userName: typeof body.userName === 'string' ? body.userName : '',
            timestamp: body.timestamp || new Date().toISOString(),
          });
          if (writeOutputFiles) {
            ensureOutputFiles();
            const pinsFile = path.join(path.dirname(LATEST_FILE), 'pinned-locations.json');
            fs.writeFileSync(pinsFile, JSON.stringify(storage.getPins(), null, 2), 'utf8');
          }
          await sendApi(201, { pin });
          return;
        }

        if (req.method === 'DELETE' && pathname.startsWith('/api/pins/')) {
          const id = decodeURIComponent(pathname.slice('/api/pins/'.length));
          const deleted = storage.deletePin(id);
          if (!deleted) {
            await sendApi(404, { error: 'Pin not found.' });
            return;
          }
          if (writeOutputFiles) {
            ensureOutputFiles();
            const pinsFile = path.join(path.dirname(LATEST_FILE), 'pinned-locations.json');
            fs.writeFileSync(pinsFile, JSON.stringify(storage.getPins(), null, 2), 'utf8');
          }
          await sendApi(200, { deleted: id });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/points') {
          const dateFilter = reqUrl.searchParams.get('date');
          const tzOffset = parseTzOffset(reqUrl);
          let points = storage.getPoints();
          if (dateFilter && dateFilter !== 'all') {
            points = points.filter((p) => toDateKey(p.timestamp, tzOffset) === dateFilter);
          }
          points = [...points].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
          sendJson(res, 200, { points });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/points') {
          const body = await readJsonBody(req);
          const { point, error } = validatePoint(body);
          if (error) {
            sendJson(res, 400, { error });
            return;
          }
          const uid = point.userId || '';
          if (uid && !storage.isUserTrackingActive(uid)) {
            sendJson(res, 200, { paused: true, tracked: false, point: null });
            return;
          }
          await enrichPoint(point);
          const saved = storage.addPoint(point);
          if (isLoopbackRequest(req) && point.userId && storage.getUser(point.userId)) {
            storage.setHostUserId(point.userId);
          }
          if (writeOutputFiles) {
            ensureOutputFiles();
            const latestPayload = writeLatestJson(saved);
            appendLogFiles(latestPayload);
          }
          await sendApi(201, { point: saved });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/points/batch') {
          const body = await readJsonBody(req, 10 * 1024 * 1024);
          const incoming = Array.isArray(body) ? body : body.points;
          if (!Array.isArray(incoming) || incoming.length === 0) {
            await sendApi(400, { error: 'Expected a non-empty array of points.' });
            return;
          }
          const validPoints = [];
          for (let i = 0; i < incoming.length; i++) {
            const { point, error } = validatePoint(incoming[i]);
            if (error) {
              await sendApi(400, { error: `Point at index ${i}: ${error}` });
              return;
            }
            validPoints.push(point);
          }
          const saved = storage.addPointsBatch(validPoints);
          await sendApi(201, { count: saved.length, points: saved });
          return;
        }

        if (req.method === 'DELETE' && pathname === '/api/points') {
          const dateFilter = reqUrl.searchParams.get('date');
          const clearAll = reqUrl.searchParams.get('all') === 'true';
          const userIdFilter = reqUrl.searchParams.get('userId');
          const tzOffset = parseTzOffset(reqUrl);
          const matchesUser = (p) => !userIdFilter || (p.userId || 'local_host') === userIdFilter;

          if (clearAll || dateFilter === 'all') {
            const removed = userIdFilter
              ? storage.clearPoints((p) => matchesUser(p))
              : storage.clearPoints(null);
            await sendApi(200, { removed });
            return;
          }
          if (!dateFilter) {
            await sendApi(400, { error: 'Specify ?date=YYYY-MM-DD or ?all=true.' });
            return;
          }
          const removed = storage.clearPoints(
            (p) => matchesUser(p) && toDateKey(p.timestamp, tzOffset) === dateFilter
          );
          await sendApi(200, { removed, date: dateFilter });
          return;
        }

        if (req.method === 'DELETE' && pathname.startsWith('/api/points/')) {
          const id = decodeURIComponent(pathname.slice('/api/points/'.length));
          const deleted = storage.deletePoint(id);
          if (!deleted) {
            await sendApi(404, { error: 'Point not found.' });
            return;
          }
          await sendApi(200, { deleted: id });
          return;
        }

        if (req.method === 'PATCH' && pathname.startsWith('/api/places/')) {
          const placeKey = decodeURIComponent(pathname.slice('/api/places/'.length));
          if (!placeKey) {
            await sendApi(400, { error: 'Place key is required.' });
            return;
          }
          const body = await readJsonBody(req);
          const updated = storage.updatePlace(placeKey, body);
          await sendApi(200, { placeKey, place: updated });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/timeline') {
          const userIdFilter = reqUrl.searchParams.get('userId');
          const tzOffset = parseTzOffset(reqUrl);
          if (isLoopbackRequest(req) && userIdFilter && storage.getUser(userIdFilter)) {
            storage.setHostUserId(userIdFilter);
          }
          let allPoints = storage.getPoints();
          if (userIdFilter) {
            allPoints = allPoints.filter((p) => (p.userId || 'local_host') === userIdFilter);
          }
          const days = buildDayIndex(allPoints, tzOffset);
          const requestedDate = reqUrl.searchParams.get('date');
          const activeDate = requestedDate || (days.length > 0 ? days[0].date : toDateKey(new Date().toISOString(), tzOffset));

          const filteredPoints =
            activeDate === 'all'
              ? allPoints
              : allPoints.filter((p) => toDateKey(p.timestamp, tzOffset) === activeDate);

          let pins = storage.getPins();
          if (userIdFilter) {
            pins = pins.filter((p) => (p.userId || 'local_host') === userIdFilter);
          }

          const trackState = userIdFilter ? storage.getUserTrackingState(userIdFilter) : null;
          const trackingPayload = trackState
            ? {
              trackingActive: trackState.active,
              trackIntervalSec: trackState.trackIntervalSec,
              settings: trackState.settings,
              user: trackState.user
                ? {
                  id: trackState.user.id,
                  userCode: trackState.user.userCode,
                  name: trackState.user.name,
                  contact: trackState.user.contact || '',
                  avatarColor: trackState.user.avatarColor || '#2563eb',
                  trackIntervalSec: trackState.trackIntervalSec,
                  settings: trackState.settings,
                }
                : null,
            }
            : { trackingActive: true };

          // Delta check for low-network silent polling
          const knownCount = Number(reqUrl.searchParams.get('knownCount'));
          const knownTopId = reqUrl.searchParams.get('knownTopId') || '';
          const knownPinCount = Number(reqUrl.searchParams.get('knownPinCount'));
          const knownAddressed = Number(reqUrl.searchParams.get('knownAddressed'));
          if (reqUrl.searchParams.has('knownCount') && Number.isFinite(knownCount) && Number.isFinite(knownPinCount)) {
            let newestPtId = '';
            let newestPtTs = -Infinity;
            let addressedCount = 0;
            for (const p of filteredPoints) {
              if (p.address) addressedCount++;
              const ts = Date.parse(p.timestamp) || 0;
              if (ts >= newestPtTs) {
                newestPtTs = ts;
                newestPtId = p.id || '';
              }
            }
            if (
              filteredPoints.length === knownCount &&
              newestPtId === knownTopId &&
              pins.length === knownPinCount &&
              (!reqUrl.searchParams.has('knownAddressed') || addressedCount === knownAddressed)
            ) {
              const userExists =
                !userIdFilter || userIdFilter === 'local_host' || Boolean(storage.getUser(userIdFilter));
              await sendApi(200, {
                unchanged: true,
                date: activeDate,
                userExists,
                deleted: userIdFilter ? storage.isUserDeleted(userIdFilter) : false,
                persistent: storage.isPersistentMode(),
                ...trackingPayload,
                userLayout: userIdFilter ? storage.getLayout('tracker', userIdFilter) : null,
              });
              return;
            }
          }

          let mutated = false;
          let externalLookups = 0;
          for (const p of filteredPoints) {
            const addrKey = `${Number(p.lat).toFixed(4)},${Number(p.lng).toFixed(4)}`;
            const elevKey = `${Number(p.lat).toFixed(3)},${Number(p.lng).toFixed(3)}`;
            if (!p.address) {
              if (addressCache.has(addrKey)) {
                p.address = addressCache.get(addrKey);
                mutated = true;
              } else if (!disableExternalEnrich && externalLookups < 1) {
                externalLookups++;
                const addr = await resolveAddress(p.lat, p.lng);
                if (addr) {
                  p.address = addr;
                  storage.markPointUpdated(p);
                  mutated = true;
                }
              }
            }
            if ((!p.altitude || Number(p.altitude) <= 0) && elevationCache.has(elevKey)) {
              p.altitude = elevationCache.get(elevKey);
              storage.markPointUpdated(p);
              mutated = true;
            }
          }
          if (mutated) {
            storage.persistNow();
            if (storage.cloudDirty && storage.hasCloudStore()) {
              await storage.flushToCloud();
            }
          }

          const timeline = segmentTimeline(filteredPoints, storage.getPlaces());
          let pinMutated = false;
          for (const pin of pins) {
            if (!pin.address) {
              const addrKey = `${Number(pin.lat).toFixed(4)},${Number(pin.lng).toFixed(4)}`;
              const resolved = addressCache.get(addrKey) || (await resolveAddress(pin.lat, pin.lng));
              if (resolved) {
                pin.address = resolved;
                storage.markPinUpdated(pin);
                pinMutated = true;
              }
            }
          }
          if (pinMutated) storage.persistNow();
          pins = [...pins].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
          const userExists =
            !userIdFilter || userIdFilter === 'local_host' || Boolean(storage.getUser(userIdFilter));
          await sendApi(200, {
            date: activeDate,
            days,
            userExists,
            deleted: userIdFilter ? storage.isUserDeleted(userIdFilter) : false,
            persistent: storage.isPersistentMode(),
            ...trackingPayload,
            userLayout: userIdFilter ? storage.getLayout('tracker', userIdFilter) : null,
            points: [...filteredPoints].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)),
            pins,
            ...timeline,
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/demo') {
          const body = await readJsonBody(req);
          const lat = Number.isFinite(Number(body.lat)) ? Number(body.lat) : 28.6139;
          const lng = Number.isFinite(Number(body.lng)) ? Number(body.lng) : 77.209;
          const date = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
            ? body.date
            : toDateKey(new Date().toISOString());
          const demoPoints = buildDemoPoints(lat, lng, date);
          const saved = storage.addPointsBatch(demoPoints);
          await sendApi(201, { date, count: saved.length });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/export') {
          const format = (reqUrl.searchParams.get('format') || 'json').toLowerCase();
          const dateFilter = reqUrl.searchParams.get('date');
          const userIdFilter = reqUrl.searchParams.get('userId');
          const tzOffset = parseTzOffset(reqUrl);
          let points = storage.getPoints();
          let pins = storage.getPins();
          if (userIdFilter) {
            points = points.filter((p) => (p.userId || 'local_host') === userIdFilter);
            pins = pins.filter((p) => (p.userId || 'local_host') === userIdFilter);
          }
          if (dateFilter && dateFilter !== 'all') {
            points = points.filter((p) => toDateKey(p.timestamp, tzOffset) === dateFilter);
          }
          points = [...points].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
          pins = [...pins].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
          const resolvedUserName = userIdFilter
            ? storage.getUser(userIdFilter)?.name ||
            (userIdFilter === 'local_host' ? 'Host Device' : points[0]?.userName || pins[0]?.userName || userIdFilter)
            : 'All Users';
          const userSlug = resolvedUserName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'user';
          const fileBase = `${userSlug}-timeline-${dateFilter || 'all'}`;
          const docTitle = `${resolvedUserName} - GeoTimeline (${dateFilter || 'All Days'})`;

          if (format === 'excel' || format === 'xls' || format === 'xlsx') {
            const xls = toExcelXml(points, pins, docTitle);
            res.writeHead(200, {
              'Content-Type': 'application/vnd.ms-excel; charset=utf-8',
              'Content-Disposition': `attachment; filename="${fileBase}.xls"`,
              'Access-Control-Allow-Origin': '*',
            });
            res.end(xls);
            return;
          }

          if (format === 'csv') {
            const csv = toCSV(points, pins);
            res.writeHead(200, {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename="${fileBase}.csv"`,
              'Access-Control-Allow-Origin': '*',
            });
            res.end(csv);
            return;
          }

          if (format === 'kml') {
            const kml = toKML(points, pins, docTitle);
            res.writeHead(200, {
              'Content-Type': 'application/vnd.google-earth.kml+xml; charset=utf-8',
              'Content-Disposition': `attachment; filename="${fileBase}.kml"`,
              'Access-Control-Allow-Origin': '*',
            });
            res.end(kml);
            return;
          }

          if (format === 'geojson') {
            const { segments } = segmentTimeline(points, storage.getPlaces());
            const geojson = toGeoJSON(points, segments);
            res.writeHead(200, {
              'Content-Type': 'application/geo+json; charset=utf-8',
              'Content-Disposition': `attachment; filename="${fileBase}.geojson"`,
              'Access-Control-Allow-Origin': '*',
            });
            res.end(JSON.stringify(geojson, null, 2));
            return;
          }

          if (format === 'gpx') {
            const gpx = toGPX(points, docTitle);
            res.writeHead(200, {
              'Content-Type': 'application/gpx+xml; charset=utf-8',
              'Content-Disposition': `attachment; filename="${fileBase}.gpx"`,
              'Access-Control-Allow-Origin': '*',
            });
            res.end(gpx);
            return;
          }

          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="${fileBase}.json"`,
            'Access-Control-Allow-Origin': '*',
          });
          res.end(
            JSON.stringify(
              { exportedAt: new Date().toISOString(), userName: resolvedUserName, points, pins },
              null,
              2
            )
          );
          return;
        }

        sendJson(res, 404, { error: 'API route not found.' });
      } catch (err) {
        if (err.message === 'INVALID_JSON') {
          sendJson(res, 400, { error: 'Malformed JSON body.' });
          return;
        }
        if (err.message === 'PAYLOAD_TOO_LARGE') {
          sendJson(res, 413, { error: 'Request payload too large.' });
          return;
        }
        sendJson(res, 500, { error: 'Internal server error.' });
      }
      return;
    }

    // Static file serving from public/
    const resolvedReqPath =
      pathname === '/' || pathname === '/landing.html'
        ? '/index.html'
        : pathname === '/tracker'
          ? '/tracker.html'
          : pathname === '/admin'
            ? '/admin.html'
            : pathname;
    const safeRel = path.normalize(resolvedReqPath).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(publicDir, safeRel);
    if (!filePath.startsWith(path.resolve(publicDir))) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) {
        filePath = path.join(publicDir, 'index.html');
      }
      fs.readFile(filePath, (readErr, content) => {
        if (readErr) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const isDynamicShell = ['.html', '.js', '.css'].includes(ext);
        const isApkDownload = ext === '.apk';
        sendCompressed(
          req,
          res,
          200,
          {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            ...(isDynamicShell || isApkDownload ? { 'Cache-Control': 'no-cache, must-revalidate' } : {}),
            ...(isApkDownload ? { 'Content-Disposition': `attachment; filename="${path.basename(filePath)}"` } : {}),
          },
          content
        );
      });
    });
  };

  return { handler, storage, port, enrichPoint };
}

function createServer(options = {}) {
  const { handler, storage, port, enrichPoint } = createAppHandler(options);
  const server = http.createServer(handler);
  return { server, storage, port, enrichPoint };
}

if (require.main === module) {
  const { server, storage, port, enrichPoint } = createServer();
  let trackerChild = null;

  server.listen(port, async () => {
    console.log(`GeoTimeline server running at http://localhost:${port}`);
    if (storage.hasCloudStore()) {
      try {
        const localBefore = JSON.parse(JSON.stringify(storage.data));
        await storage.seedCloudIfEmpty(localBefore);
        console.log('Cloud database synced and tables ready.');
      } catch (err) {
        console.error('[Cloud DB startup sync]', err.message);
      }
    }
    if (process.env.DISABLE_AUTO_TRACKER !== 'true' && process.platform === 'win32') {
      trackerChild = startWindowsLocationTracker({ storage, enrichPoint, standalone: false });
    }
  });

  const shutdown = () => {
    if (trackerChild) trackerChild.kill();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createServer, createAppHandler, buildDemoPoints };
