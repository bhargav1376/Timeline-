const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  haversineDistance,
  formatDMS,
  validatePoint,
  segmentTimeline,
  toGeoJSON,
  toGPX,
} = require('../server/timelineEngine');
const { createServer } = require('../server/index');
const { TimelineStorage } = require('../server/storage');
const { parseWatcherLine, hasPositionChanged } = require('../server/liveTracker');

describe('timelineEngine', () => {
  it('computes accurate Haversine distance', () => {
    const dist = haversineDistance(28.6139, 77.209, 28.6239, 77.209);
    assert.ok(dist > 1100 && dist < 1120, `Expected ~1111m, got ${dist}`);
  });

  it('formats DMS coordinates properly', () => {
    const dms = formatDMS(28.6139, 77.209);
    assert.ok(dms.includes('28°36\''));
    assert.ok(dms.includes('77°12\''));
  });

  it('validates lat/lng bounds strictly', () => {
    assert.ok(validatePoint({ lat: 95, lng: 0 }).error);
    assert.ok(validatePoint({ lat: 10, lng: -190 }).error);
    const ok = validatePoint({ lat: 28.61391234, lng: 77.20901234, accuracy: 6.5 });
    assert.equal(ok.error, undefined);
    assert.equal(ok.point.lat, 28.6139123);
    assert.equal(ok.point.lng, 77.2090123);
  });

  it('segments visits and connecting trips chronologically', () => {
    const t0 = Date.parse('2026-12-11T09:00:00.000Z');
    const points = [
      { id: '1', lat: 28.6139, lng: 77.209, accuracy: 5, timestamp: new Date(t0).toISOString(), source: 'gps', label: 'Home', category: 'home', address: '' },
      { id: '2', lat: 28.61392, lng: 77.20902, accuracy: 6, timestamp: new Date(t0 + 10 * 60000).toISOString(), source: 'gps', label: '', category: '', address: '' },
      { id: '3', lat: 28.618, lng: 77.213, accuracy: 10, timestamp: new Date(t0 + 15 * 60000).toISOString(), source: 'gps', label: '', category: '', address: '' },
      { id: '4', lat: 28.622, lng: 77.218, accuracy: 8, timestamp: new Date(t0 + 22 * 60000).toISOString(), source: 'gps', label: 'Office', category: 'work', address: '' },
      { id: '5', lat: 28.62201, lng: 77.21801, accuracy: 7, timestamp: new Date(t0 + 40 * 60000).toISOString(), source: 'gps', label: '', category: '', address: '' },
    ];

    const result = segmentTimeline(points);
    assert.equal(result.summary.visitCount, 2);
    assert.equal(result.summary.tripCount, 1);
    assert.ok(result.summary.totalDistanceMeters > 1000);
    assert.equal(result.segments[0].type, 'visit');
    assert.equal(result.segments[0].label, 'Home');
    assert.equal(result.segments[1].type, 'trip');
    assert.equal(result.segments[2].type, 'visit');
    assert.equal(result.segments[2].label, 'Office');

    const geojson = toGeoJSON(points, result.segments);
    assert.equal(geojson.type, 'FeatureCollection');
    assert.equal(geojson.features.length, 3);

    const gpx = toGPX(points);
    assert.ok(gpx.includes('<gpx'));
    assert.ok(gpx.includes('lat="28.6139"'));
  });
});

describe('API integration', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geotimeline-test-'));
  const dataFile = path.join(tmpDir, 'timeline.json');
  const { server } = createServer({
    port: 0,
    dataFile,
    googleMapsApiKey: '',
    writeOutputFiles: false,
    disableExternalEnrich: true,
    adminId: 'testadmin',
    adminPassword: 'secret',
  });

  let baseUrl = '';

  after(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports POST /api/points, GET /api/timeline, PATCH /api/places, demo, and export', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    // Health
    const healthResp = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthResp.status, 200);
    const health = await healthResp.json();
    assert.equal(health.ok, true);

    // Invalid point
    const badResp = await fetch(`${baseUrl}/api/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 120, lng: 10 }),
    });
    assert.equal(badResp.status, 400);

    // Valid point
    const postResp = await fetch(`${baseUrl}/api/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: 28.6139,
        lng: 77.209,
        accuracy: 7,
        label: 'My Exact Spot',
        source: 'manual',
        timestamp: '2026-12-11T10:00:00.000Z',
      }),
    });
    assert.equal(postResp.status, 201);

    // Demo route
    const demoResp = await fetch(`${baseUrl}/api/demo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 28.6139, lng: 77.209, date: '2026-12-11' }),
    });
    assert.equal(demoResp.status, 201);

    // Timeline fetch
    const tlResp = await fetch(`${baseUrl}/api/timeline?date=2026-12-11`);
    assert.equal(tlResp.status, 200);
    const tl = await tlResp.json();
    assert.ok(tl.segments.length >= 3);
    assert.ok(tl.summary.totalDistanceMeters > 0);

    // Rename place
    const firstVisit = tl.segments.find((s) => s.type === 'visit');
    const patchResp = await fetch(`${baseUrl}/api/places/${encodeURIComponent(firstVisit.placeKey)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Updated HQ', category: 'work' }),
    });
    assert.equal(patchResp.status, 200);

    const tlAfter = await (await fetch(`${baseUrl}/api/timeline?date=2026-12-11`)).json();
    const renamedVisit = tlAfter.segments.find((s) => s.placeKey === firstVisit.placeKey);
    assert.equal(renamedVisit.label, 'Updated HQ');

    // Exports
    const geoResp = await fetch(`${baseUrl}/api/export?format=geojson&date=2026-12-11`);
    assert.equal(geoResp.status, 200);
    const geo = await geoResp.json();
    assert.equal(geo.type, 'FeatureCollection');

    const gpxResp = await fetch(`${baseUrl}/api/export?format=gpx&date=2026-12-11`);
    assert.equal(gpxResp.status, 200);
    const gpxText = await gpxResp.text();
    assert.ok(gpxText.includes('<gpx'));

    // Config & geocode validation
    const cfgResp = await fetch(`${baseUrl}/api/config`);
    assert.equal(cfgResp.status, 200);
    const cfg = await cfgResp.json();
    assert.equal(cfg.mapProvider, 'leaflet');

    const badGeoResp = await fetch(`${baseUrl}/api/geocode?lat=999&lng=10`);
    assert.equal(badGeoResp.status, 400);

    const noKeyGeoResp = await fetch(`${baseUrl}/api/geocode?lat=28.6139&lng=77.209`);
    assert.equal(noKeyGeoResp.status, 200);
    const noKeyGeo = await noKeyGeoResp.json();
    assert.equal(noKeyGeo.provider, 'none');

    // Latest point endpoint
    const latestResp = await fetch(`${baseUrl}/api/latest`);
    assert.equal(latestResp.status, 200);
    const latestData = await latestResp.json();
    assert.ok(latestData.latest);
    assert.equal(typeof latestData.latest.lat, 'number');

    // Elevation validation
    const badElevResp = await fetch(`${baseUrl}/api/elevation?lat=999&lng=10`);
    assert.equal(badElevResp.status, 400);

    // Pins CRUD
    const badPinResp = await fetch(`${baseUrl}/api/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '', lat: 17.42, lng: 78.32 }),
    });
    assert.equal(badPinResp.status, 400);

    const pinResp = await fetch(`${baseUrl}/api/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'pin_fixed_sync_1', name: 'My Home', lat: 17.4259, lng: 78.3263, category: 'home' }),
    });
    assert.equal(pinResp.status, 201);
    const createdPin = (await pinResp.json()).pin;
    assert.equal(createdPin.name, 'My Home');
    assert.equal(createdPin.id, 'pin_fixed_sync_1');

    // Duplicate re-sync of same pin ID does not create a second entry
    const dupPinResp = await fetch(`${baseUrl}/api/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'pin_fixed_sync_1', name: 'My Home', lat: 17.4259, lng: 78.3263, category: 'home' }),
    });
    assert.equal(dupPinResp.status, 201);

    const listPinsResp = await fetch(`${baseUrl}/api/pins`);
    assert.equal(listPinsResp.status, 200);
    const pinsData = await listPinsResp.json();
    assert.equal(pinsData.pins.length, 1);

    const delPinResp = await fetch(`${baseUrl}/api/pins/${encodeURIComponent(createdPin.id)}`, {
      method: 'DELETE',
    });
    assert.equal(delPinResp.status, 200);

    // Multi-user profile & Admin APIs (min 3 char name)
    const badUserResp = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ab' }),
    });
    assert.equal(badUserResp.status, 400);

    const userResp = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Ananya', contact: '@ananya', avatarColor: '#ec4899' }),
    });
    assert.equal(userResp.status, 201);
    const createdUser = (await userResp.json()).user;
    assert.equal(createdUser.name, 'Ananya');

    const userPtResp = await fetch(`${baseUrl}/api/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: 17.44,
        lng: 78.38,
        accuracy: 15,
        userId: createdUser.id,
        userName: createdUser.name,
        timestamp: '2026-12-12T07:00:00.000Z',
      }),
    });
    assert.equal(userPtResp.status, 201);

    // Unauthenticated admin access blocked
    const unauthResp = await fetch(`${baseUrl}/api/admin/users`);
    assert.equal(unauthResp.status, 401);

    const badLoginResp = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'testadmin', password: 'wrong' }),
    });
    assert.equal(badLoginResp.status, 401);

    const loginResp = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'testadmin', password: 'secret' }),
    });
    assert.equal(loginResp.status, 200);
    const { token: adminToken } = await loginResp.json();
    assert.ok(adminToken);

    const adminUsersResp = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminUsersResp.status, 200);
    const adminUsersData = await adminUsersResp.json();
    const ananyaSummary = adminUsersData.users.find((u) => u.id === createdUser.id);
    assert.ok(ananyaSummary);
    assert.equal(ananyaSummary.pointCount, 1);
    assert.equal(ananyaSummary.latestPoint.lat, 17.44);

    const adminTlResp = await fetch(
      `${baseUrl}/api/admin/users/${encodeURIComponent(createdUser.id)}/timeline?date=2026-12-12`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(adminTlResp.status, 200);
    const adminTlData = await adminTlResp.json();
    assert.equal(adminTlData.points.length, 1);
    assert.equal(adminTlData.user.name, 'Ananya');
    assert.equal(adminTlData.user.trackIntervalSec, 5);

    // User updates their own tracking time frame (10s) & map settings
    const userSettingsResp = await fetch(
      `${baseUrl}/api/users/${encodeURIComponent(createdUser.id)}/settings`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trackIntervalSec: 10,
          settings: { mapLayer: 'google_hybrid', toastsEnabled: false, theme: 'light' },
        }),
      }
    );
    assert.equal(userSettingsResp.status, 200);
    const userSettingsData = await userSettingsResp.json();
    assert.equal(userSettingsData.trackIntervalSec, 10);
    assert.equal(userSettingsData.settings.mapLayer, 'google_hybrid');

    // Admin sees user's updated settings and overrides status + custom 45s time frame
    const adminCheckResp = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const adminCheckUser = (await adminCheckResp.json()).users.find((u) => u.id === createdUser.id);
    assert.equal(adminCheckUser.trackIntervalSec, 10);
    assert.equal(adminCheckUser.contact, '@ananya');

    const adminPatchResp = await fetch(
      `${baseUrl}/api/admin/users/${encodeURIComponent(createdUser.id)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          trackingActive: false,
          trackIntervalSec: 45,
          contact: '@ananya_new',
          settings: { mapLayer: 'osm', toastsEnabled: true, theme: 'dark' },
        }),
      }
    );
    assert.equal(adminPatchResp.status, 200);
    const adminPatchData = await adminPatchResp.json();
    assert.equal(adminPatchData.user.trackingActive, false);
    assert.equal(adminPatchData.user.trackIntervalSec, 45);
    assert.equal(adminPatchData.user.contact, '@ananya_new');
    assert.equal(adminPatchData.user.settings.mapLayer, 'osm');

    // User device polling /api/tracking receives admin's Start/Stop & 45s time frame
    const trackPollResp = await fetch(
      `${baseUrl}/api/tracking?userId=${encodeURIComponent(createdUser.id)}`
    );
    assert.equal(trackPollResp.status, 200);
    const trackPollData = await trackPollResp.json();
    assert.equal(trackPollData.active, false);
    assert.equal(trackPollData.trackIntervalSec, 45);
    assert.equal(trackPollData.settings.mapLayer, 'osm');

    // Re-enable tracking before continuing export assertions
    await fetch(`${baseUrl}/api/admin/users/${encodeURIComponent(createdUser.id)}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ trackingActive: true }),
    });

    // Strict per-user isolation on GET /api/timeline and GET /api/export
    const isolatedTlResp = await fetch(
      `${baseUrl}/api/timeline?date=all&userId=${encodeURIComponent(createdUser.id)}`
    );
    assert.equal(isolatedTlResp.status, 200);
    const isolatedTlData = await isolatedTlResp.json();
    assert.equal(isolatedTlData.points.length, 1);
    assert.equal(isolatedTlData.points[0].lat, 17.44);

    const isolatedExportResp = await fetch(
      `${baseUrl}/api/export?format=json&date=all&userId=${encodeURIComponent(createdUser.id)}`
    );
    assert.equal(isolatedExportResp.status, 200);
    const isolatedExportData = await isolatedExportResp.json();
    assert.equal(isolatedExportData.points.length, 1);
    assert.equal(isolatedExportData.points[0].lat, 17.44);
    assert.equal(isolatedExportData.userName, 'Ananya');

    // Excel (.xls), CSV, and KML export formats
    const excelResp = await fetch(
      `${baseUrl}/api/export?format=excel&date=all&userId=${encodeURIComponent(createdUser.id)}`
    );
    assert.equal(excelResp.status, 200);
    assert.match(excelResp.headers.get('content-disposition') || '', /ananya-timeline-all\.xls/);
    const excelText = await excelResp.text();
    assert.match(excelText, /<Workbook/);
    assert.match(excelText, /17\.44/);

    const csvResp = await fetch(
      `${baseUrl}/api/export?format=csv&date=all&userId=${encodeURIComponent(createdUser.id)}`
    );
    assert.equal(csvResp.status, 200);
    const csvText = await csvResp.text();
    assert.match(csvText, /Latitude,Longitude/);
    assert.match(csvText, /17\.44/);

    const kmlResp = await fetch(
      `${baseUrl}/api/export?format=kml&date=all&userId=${encodeURIComponent(createdUser.id)}`
    );
    assert.equal(kmlResp.status, 200);
    const kmlText = await kmlResp.text();
    assert.match(kmlText, /<kml/);
    assert.match(kmlText, /78\.38,17\.44/);

    // Admin DELETE /api/admin/users/:id requires auth and removes user + points
    const unauthDelUserResp = await fetch(
      `${baseUrl}/api/admin/users/${encodeURIComponent(createdUser.id)}`,
      { method: 'DELETE' }
    );
    assert.equal(unauthDelUserResp.status, 401);

    const delUserResp = await fetch(
      `${baseUrl}/api/admin/users/${encodeURIComponent(createdUser.id)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      }
    );
    assert.equal(delUserResp.status, 200);
    const delUserData = await delUserResp.json();
    assert.equal(delUserData.deleted, true);
    assert.equal(delUserData.removedPoints, 1);

    const afterDelUsersResp = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(afterDelUsersResp.status, 200);
    const afterDelUsersData = await afterDelUsersResp.json();
    assert.equal(
      afterDelUsersData.users.some((u) => u.id === createdUser.id),
      false
    );

    // Deleted user returns 404 + deleted:true on GET /api/users/:id and userExists:false + deleted:true on timeline
    const checkDeletedUserResp = await fetch(
      `${baseUrl}/api/users/${encodeURIComponent(createdUser.id)}`
    );
    assert.equal(checkDeletedUserResp.status, 404);
    const checkDeletedUserData = await checkDeletedUserResp.json();
    assert.equal(checkDeletedUserData.deleted, true);

    const deletedTlResp = await fetch(
      `${baseUrl}/api/timeline?date=all&userId=${encodeURIComponent(createdUser.id)}`
    );
    const deletedTlData = await deletedTlResp.json();
    assert.equal(deletedTlData.userExists, false);
    assert.equal(deletedTlData.deleted, true);

    // Timezone-accurate date filtering across UTC midnight (e.g. 00:34 IST = 19:04Z prev UTC day) + user self-delete
    const tzUserResp = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Midnight Tester' }),
    });
    assert.equal(tzUserResp.status, 201);
    const tzUser = (await tzUserResp.json()).user;

    const tzPtResp = await fetch(`${baseUrl}/api/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: 17.4068,
        lng: 78.375,
        userId: tzUser.id,
        userName: tzUser.name,
        timestamp: '2026-12-14T19:04:30.000Z',
      }),
    });
    assert.equal(tzPtResp.status, 201);

    const tzTlResp = await fetch(
      `${baseUrl}/api/timeline?date=2026-12-15&tzOffset=-330&userId=${encodeURIComponent(tzUser.id)}`
    );
    assert.equal(tzTlResp.status, 200);
    const tzTlData = await tzTlResp.json();
    assert.equal(tzTlData.points.length, 1);
    assert.equal(tzTlData.date, '2026-12-15');
    assert.equal(tzTlData.trackIntervalSec, 5);

    const selfDelResp = await fetch(`${baseUrl}/api/users/${encodeURIComponent(tzUser.id)}`, {
      method: 'DELETE',
    });
    assert.equal(selfDelResp.status, 200);
    const selfDelData = await selfDelResp.json();
    assert.equal(selfDelData.deleted, true);

    // Vercel rewrite style /api?__path=... preserves subpaths and query parameters
    const rewrittenHealth = await fetch(`${baseUrl}/api?__path=health`);
    assert.equal(rewrittenHealth.status, 200);
    assert.equal((await rewrittenHealth.json()).ok, true);

    const rewrittenTl = await fetch(
      `${baseUrl}/api?date=all&userId=${encodeURIComponent(createdUser.id)}&__path=timeline`
    );
    assert.equal(rewrittenTl.status, 200);
    assert.equal((await rewrittenTl.json()).deleted, true);

    // Multiple users can register with the exact same name and get distinct unique IDs & codes
    const sameNameResp1 = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Ananya' }),
    });
    const sameNameResp2 = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Ananya' }),
    });
    assert.equal(sameNameResp1.status, 201);
    assert.equal(sameNameResp2.status, 201);
    const u1 = (await sameNameResp1.json()).user;
    const u2 = (await sameNameResp2.json()).user;
    assert.equal(u1.id !== u2.id, true);
    assert.ok(u1.userCode && u2.userCode);
    assert.ok(u1.userCode.startsWith('BA-'));
    assert.ok(u2.userCode.startsWith('BA-'));
    assert.notEqual(u1.userCode, u2.userCode);

    // Unique ID login endpoint resolves case-insensitive userCode and full user ID
    const loginCodeResp = await fetch(`${baseUrl}/api/users/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uniqueId: u1.userCode.toLowerCase() }),
    });
    assert.equal(loginCodeResp.status, 200);
    const loginCodeData = await loginCodeResp.json();
    assert.equal(loginCodeData.exists, true);
    assert.equal(loginCodeData.user.id, u1.id);

    // GET /api/users/:code resolves by Unique ID code as well
    const lookupCodeResp = await fetch(
      `${baseUrl}/api/users/${encodeURIComponent(u1.userCode)}`
    );
    assert.equal(lookupCodeResp.status, 200);
    const lookupCodeData = await lookupCodeResp.json();
    assert.equal(lookupCodeData.user.id, u1.id);

    // Unknown Unique ID returns 404
    const missingLoginResp = await fetch(`${baseUrl}/api/users/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uniqueId: 'BA-NONEXISTENT' }),
    });
    assert.equal(missingLoginResp.status, 404);

    // Gradient badge color CSS string is stored verbatim without truncation
    const gradCss = 'linear-gradient(135deg, #f97316, #ec4899)';
    const gradUserResp = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'GradientUser', avatarColor: gradCss }),
    });
    assert.equal(gradUserResp.status, 201);
    const gradUser = (await gradUserResp.json()).user;
    assert.equal(gradUser.avatarColor, gradCss);

    // Per-user tracking is active by default and completely isolated across accounts
    const trackGetU1 = await fetch(`${baseUrl}/api/tracking?userId=${encodeURIComponent(u1.id)}`);
    const trackGetU2 = await fetch(`${baseUrl}/api/tracking?userId=${encodeURIComponent(u2.id)}`);
    assert.equal(trackGetU1.status, 200);
    assert.equal((await trackGetU1.json()).active, true);
    assert.equal((await trackGetU2.json()).active, true);

    // Stopping u1 pauses ONLY u1, leaving u2 active
    const trackStopU1 = await fetch(`${baseUrl}/api/tracking`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: u1.id, active: false }),
    });
    assert.equal(trackStopU1.status, 200);
    assert.equal((await trackStopU1.json()).active, false);

    const trackCheckU2 = await fetch(`${baseUrl}/api/tracking?userId=${encodeURIComponent(u2.id)}`);
    assert.equal((await trackCheckU2.json()).active, true);

    // Points posted for paused u1 are ignored while u2 still saves normally
    const blockedU1Point = await fetch(`${baseUrl}/api/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: 17.4265,
        lng: 78.3269,
        userId: u1.id,
        userName: u1.name,
        source: 'gps',
      }),
    });
    assert.equal(blockedU1Point.status, 200);
    assert.equal((await blockedU1Point.json()).paused, true);

    const allowedU2Point = await fetch(`${baseUrl}/api/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: 17.4266,
        lng: 78.327,
        userId: u2.id,
        userName: u2.name,
        source: 'gps',
      }),
    });
    assert.equal(allowedU2Point.status, 201);

    // Admin can toggle tracking status for u1 via /api/admin/users/:id/tracking
    const adminStartU1 = await fetch(
      `${baseUrl}/api/admin/users/${encodeURIComponent(u1.id)}/tracking`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ active: true }),
      }
    );
    assert.equal(adminStartU1.status, 200);
    assert.equal((await adminStartU1.json()).active, true);

    const adminListAfter = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const adminUsersList = (await adminListAfter.json()).users;
    const foundU1 = adminUsersList.find((item) => item.id === u1.id);
    assert.equal(foundU1?.trackingActive, true);
  });
});

describe('liveTracker', () => {
  it('parses valid watcher JSON output and ignores permission errors', () => {
    const valid = parseWatcherLine(
      JSON.stringify({ lat: 17.4260712, lng: 78.3261022, accuracy: 110, timestamp: '2026-12-11T19:00:00Z' })
    );
    assert.ok(valid);
    assert.equal(valid.lat, 17.4260712);
    assert.equal(valid.lng, 78.3261022);
    assert.equal(valid.accuracy, 110);

    assert.equal(parseWatcherLine('{"error":"PERMISSION_DENIED"}'), null);
    assert.equal(parseWatcherLine('not-json'), null);
  });

  it('detects even tiny changes in lat or lng when minMoveMeters is 0', () => {
    const base = { lat: 17.4259287, lng: 78.3263684 };
    assert.equal(hasPositionChanged(base, { lat: 17.4259287, lng: 78.3263684 }, 0), false);
    assert.equal(hasPositionChanged(base, { lat: 17.4259288, lng: 78.3263684 }, 0), true);
    assert.equal(hasPositionChanged(base, { lat: 17.4259287, lng: 78.3263685 }, 0), true);
  });

  it('deduplicates same-spot points within 8s and merges missing address/altitude', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-test-'));
    const file = path.join(dir, 'timeline.json');
    const store = new TimelineStorage(file);
    store.addPoint({
      lat: 17.426054,
      lng: 78.32642,
      accuracy: 97,
      altitude: 0,
      address: '',
      timestamp: '2026-12-12T06:09:37.000Z',
    });
    store.addPoint({
      lat: 17.426054,
      lng: 78.32642,
      accuracy: 94,
      altitude: 577,
      address: 'Ward 105 Gachibowli',
      timestamp: '2026-12-12T06:09:38.000Z',
    });
    assert.equal(store.getPoints().length, 1);
    assert.equal(store.getPoints()[0].address, 'Ward 105 Gachibowli');
    assert.equal(store.getPoints()[0].altitude, 577);
    assert.equal(store.getPoints()[0].accuracy, 94);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('persists hostUserId for background attribution and clears it when user is deleted', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-user-test-'));
    const file = path.join(dir, 'timeline.json');
    const store = new TimelineStorage(file);
    const user = store.upsertUser({ name: 'Bhargav' });
    store.setHostUserId(user.id);
    assert.equal(store.getHostUserId(), user.id);

    const reloaded = new TimelineStorage(file);
    assert.equal(reloaded.getHostUserId(), user.id);

    reloaded.deleteUser(user.id);
    assert.equal(reloaded.getHostUserId(), '');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('caps trackIntervalSec at 60 minutes (3600s) and preserves exact 5s cadence fixes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exact-cadence-test-'));
    const file = path.join(dir, 'timeline.json');
    const store = new TimelineStorage(file);
    assert.equal(store.normalizeTrackIntervalSec(9000), 3600);
    assert.equal(store.normalizeTrackIntervalSec(3600), 3600);
    assert.equal(store.normalizeTrackIntervalSec(5), 5);

    const user = store.upsertUser({ name: 'ExactCadence', trackIntervalSec: 7200 });
    assert.equal(user.trackIntervalSec, 3600);

    store.addPoint({
      lat: 17.426054,
      lng: 78.32642,
      userId: user.id,
      intervalSec: 5,
      exactTick: true,
      timestamp: '2026-12-16T10:00:00.000Z',
    });
    store.addPoint({
      lat: 17.426054,
      lng: 78.32642,
      userId: user.id,
      intervalSec: 5,
      exactTick: true,
      timestamp: '2026-12-16T10:00:05.000Z',
    });
    store.addPoint({
      lat: 17.426054,
      lng: 78.32642,
      userId: user.id,
      intervalSec: 5,
      exactTick: true,
      timestamp: '2026-12-16T10:00:10.000Z',
    });
    assert.equal(store.getPoints().length, 3);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
