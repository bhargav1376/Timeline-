/**
 * Geospatial utilities, timeline segmentation (Visits & Trips),
 * and GeoJSON/GPX exporters for GeoTimeline.
 */

const EARTH_RADIUS_METERS = 6371000;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Computes great-circle distance in meters between two WGS84 coordinates.
 */
function haversineDistance(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

/**
 * Formats decimal degrees into DMS (Degrees Minutes Seconds) string.
 */
function formatDMS(lat, lng) {
  const formatPart = (val, posHem, negHem) => {
    const hem = val >= 0 ? posHem : negHem;
    const abs = Math.abs(val);
    const deg = Math.floor(abs);
    const minFloat = (abs - deg) * 60;
    const min = Math.floor(minFloat);
    const sec = ((minFloat - min) * 60).toFixed(1);
    return `${deg}°${min}'${sec}"${hem}`;
  };
  return `${formatPart(lat, 'N', 'S')} ${formatPart(lng, 'E', 'W')}`;
}

/**
 * Validates and normalizes an incoming location point.
 */
function validatePoint(input) {
  if (!input || typeof input !== 'object') {
    return { error: 'Point payload must be a JSON object.' };
  }

  const lat = Number(input.lat);
  const lng = Number(input.lng);

  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    return { error: 'Invalid latitude: must be a finite number between -90 and 90.' };
  }
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
    return { error: 'Invalid longitude: must be a finite number between -180 and 180.' };
  }

  const accuracy =
    input.accuracy !== undefined && input.accuracy !== null && Number.isFinite(Number(input.accuracy))
      ? Math.max(0, Number(input.accuracy))
      : null;

  const altitude =
    input.altitude !== undefined && input.altitude !== null && Number.isFinite(Number(input.altitude))
      ? Number(input.altitude)
      : null;

  const speed =
    input.speed !== undefined && input.speed !== null && Number.isFinite(Number(input.speed))
      ? Math.max(0, Number(input.speed))
      : null;

  const heading =
    input.heading !== undefined && input.heading !== null && Number.isFinite(Number(input.heading))
      ? ((Number(input.heading) % 360) + 360) % 360
      : null;

  let timestamp = input.timestamp ? new Date(input.timestamp).toISOString() : new Date().toISOString();
  if (Number.isNaN(Date.parse(timestamp))) {
    return { error: 'Invalid timestamp.' };
  }

  const allowedSources = new Set(['gps', 'manual', 'simulated', 'import']);
  const source = allowedSources.has(input.source) ? input.source : 'gps';

  const rawInterval = Number(input.intervalSec);
  const intervalSec =
    Number.isFinite(rawInterval) && rawInterval >= 1
      ? Math.min(3600, Math.max(1, Math.round(rawInterval)))
      : null;

  return {
    point: {
      id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null,
      lat: Number(lat.toFixed(7)),
      lng: Number(lng.toFixed(7)),
      accuracy,
      altitude,
      speed,
      heading,
      timestamp,
      source,
      label: typeof input.label === 'string' ? input.label.trim().slice(0, 120) : '',
      category: typeof input.category === 'string' ? input.category.trim().slice(0, 40) : '',
      address: typeof input.address === 'string' ? input.address.trim().slice(0, 240) : '',
      userId: typeof input.userId === 'string' ? input.userId.trim().slice(0, 80) : '',
      userName: typeof input.userName === 'string' ? input.userName.trim().slice(0, 80) : '',
      ...(intervalSec !== null ? { intervalSec } : {}),
      ...(input.exactTick === true ? { exactTick: true } : {}),
    },
  };
}

/**
 * Returns YYYY-MM-DD key from an ISO timestamp.
 * When tzOffsetMinutes (JS Date.getTimezoneOffset()) is provided, shifts UTC timestamp
 * into the caller's timezone so midnight boundaries match the user's device on UTC servers.
 */
function toDateKey(isoTimestamp, tzOffsetMinutes = null) {
  const ts = Date.parse(isoTimestamp);
  if (Number.isFinite(ts) && Number.isFinite(tzOffsetMinutes)) {
    const shifted = new Date(ts - tzOffsetMinutes * 60000);
    const year = shifted.getUTCFullYear();
    const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const day = String(shifted.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  const d = new Date(isoTimestamp);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Generates a deterministic spatial grid key for a place (~55m cell).
 */
function placeGridKey(lat, lng) {
  const latBucket = Math.round(lat * 2000);
  const lngBucket = Math.round(lng * 2000);
  return `${latBucket}:${lngBucket}`;
}

function inferTravelMode(avgSpeedKmh, distanceMeters) {
  if (distanceMeters < 30 && avgSpeedKmh < 1.5) return 'stationary';
  if (avgSpeedKmh < 7.5) return 'walking';
  if (avgSpeedKmh < 24) return 'cycling';
  return 'driving';
}

function computeCentroid(pts) {
  let sumLat = 0;
  let sumLng = 0;
  let minAcc = null;
  for (const p of pts) {
    sumLat += p.lat;
    sumLng += p.lng;
    if (p.accuracy !== null && (minAcc === null || p.accuracy < minAcc)) {
      minAcc = p.accuracy;
    }
  }
  return {
    lat: Number((sumLat / pts.length).toFixed(7)),
    lng: Number((sumLng / pts.length).toFixed(7)),
    bestAccuracy: minAcc,
  };
}

function buildVisitSegment(cluster, placeOverrides = {}) {
  const centroid = computeCentroid(cluster);
  const startTime = cluster[0].timestamp;
  const endTime = cluster[cluster.length - 1].timestamp;
  const durationMs = Math.max(0, Date.parse(endTime) - Date.parse(startTime));

  const labeledPoint = [...cluster].reverse().find((p) => p.label);
  const categorizedPoint = [...cluster].reverse().find((p) => p.category);
  const addressedPoint = [...cluster].reverse().find((p) => p.address);
  const placeKey = placeGridKey(centroid.lat, centroid.lng);
  const override = placeOverrides[placeKey] || {};

  return {
    id: `visit_${cluster[0].id || Date.parse(startTime)}`,
    type: 'visit',
    placeKey,
    lat: centroid.lat,
    lng: centroid.lng,
    dms: formatDMS(centroid.lat, centroid.lng),
    accuracy: centroid.bestAccuracy,
    label: override.label || (labeledPoint ? labeledPoint.label : '') || 'Pinned Location',
    category: override.category || (categorizedPoint ? categorizedPoint.category : '') || 'pin',
    address: override.address || (addressedPoint ? addressedPoint.address : '') || '',
    notes: override.notes || '',
    startTime,
    endTime,
    durationMs,
    pointCount: cluster.length,
    points: cluster,
  };
}

function buildTripSegment(pts) {
  let distanceMeters = 0;
  for (let i = 1; i < pts.length; i++) {
    distanceMeters += haversineDistance(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng);
  }
  const startTime = pts[0].timestamp;
  const endTime = pts[pts.length - 1].timestamp;
  const durationMs = Math.max(0, Date.parse(endTime) - Date.parse(startTime));
  const hours = durationMs / 3600000;
  const avgSpeedKmh = hours > 0 ? (distanceMeters / 1000) / hours : 0;

  return {
    id: `trip_${pts[0].id || Date.parse(startTime)}`,
    type: 'trip',
    startTime,
    endTime,
    durationMs,
    distanceMeters: Math.round(distanceMeters),
    avgSpeedKmh: Number(avgSpeedKmh.toFixed(1)),
    mode: inferTravelMode(avgSpeedKmh, distanceMeters),
    startLat: pts[0].lat,
    startLng: pts[0].lng,
    endLat: pts[pts.length - 1].lat,
    endLng: pts[pts.length - 1].lng,
    pointCount: pts.length,
    points: pts,
  };
}

/**
 * Segments sorted location points into Google Timeline-style Visits and Trips.
 */
function segmentTimeline(rawPoints, placeOverrides = {}, options = {}) {
  const clusterRadiusMeters = options.clusterRadiusMeters ?? 65;
  const minVisitDurationMs = options.minVisitDurationMs ?? 120000; // 2 minutes

  const points = [...rawPoints].sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
  );

  if (points.length === 0) {
    return {
      segments: [],
      summary: {
        pointCount: 0,
        visitCount: 0,
        tripCount: 0,
        totalDistanceMeters: 0,
        movingDurationMs: 0,
        visitDurationMs: 0,
        latestPoint: null,
      },
    };
  }

  // Group into spatial/temporal clusters first
  const rawClusters = [];
  let currentCluster = [points[0]];

  for (let i = 1; i < points.length; i++) {
    const pt = points[i];
    const anchor = computeCentroid(currentCluster);
    const dist = haversineDistance(anchor.lat, anchor.lng, pt.lat, pt.lng);
    const adaptiveRadius = Math.min(
      140,
      Math.max(clusterRadiusMeters, (pt.accuracy || 0) * 0.6)
    );

    if (dist <= adaptiveRadius) {
      currentCluster.push(pt);
    } else {
      rawClusters.push(currentCluster);
      currentCluster = [pt];
    }
  }
  rawClusters.push(currentCluster);

  const segments = [];
  let pendingTripPoints = [];

  const flushPendingTrip = (nextAnchorPoint = null) => {
    if (pendingTripPoints.length === 0) return;
    const tripPts = nextAnchorPoint
      ? [...pendingTripPoints, nextAnchorPoint]
      : [...pendingTripPoints];
    if (tripPts.length >= 2) {
      segments.push(buildTripSegment(tripPts));
    }
    pendingTripPoints = [];
  };

  for (let i = 0; i < rawClusters.length; i++) {
    const cluster = rawClusters[i];
    const duration =
      Date.parse(cluster[cluster.length - 1].timestamp) - Date.parse(cluster[0].timestamp);
    const hasManualOrLabeled = cluster.some((p) => p.source === 'manual' || Boolean(p.label));
    const isSingleIsolatedPoint = rawClusters.length === 1;
    const isVisit =
      duration >= minVisitDurationMs || hasManualOrLabeled || isSingleIsolatedPoint;

    if (isVisit) {
      if (pendingTripPoints.length > 0) {
        flushPendingTrip(cluster[0]);
      } else if (segments.length > 0 && segments[segments.length - 1].type === 'visit') {
        // Direct jump between two visits -> synthesize connecting trip
        const prevVisit = segments[segments.length - 1];
        const prevLast = prevVisit.points[prevVisit.points.length - 1];
        segments.push(buildTripSegment([prevLast, cluster[0]]));
      }
      segments.push(buildVisitSegment(cluster, placeOverrides));
    } else {
      if (pendingTripPoints.length === 0 && segments.length > 0) {
        const prevSeg = segments[segments.length - 1];
        if (prevSeg.type === 'visit') {
          pendingTripPoints.push(prevSeg.points[prevSeg.points.length - 1]);
        }
      }
      pendingTripPoints.push(...cluster);
    }
  }

  flushPendingTrip();

  // Compute summary metrics
  let totalDistanceMeters = 0;
  let movingDurationMs = 0;
  let visitDurationMs = 0;
  let visitCount = 0;
  let tripCount = 0;

  for (const seg of segments) {
    if (seg.type === 'visit') {
      visitCount++;
      visitDurationMs += seg.durationMs;
    } else {
      tripCount++;
      totalDistanceMeters += seg.distanceMeters;
      movingDurationMs += seg.durationMs;
    }
  }

  let pointPathMeters = 0;
  for (let i = 1; i < points.length; i++) {
    const d = haversineDistance(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
    if (d >= 1.5 && d <= 200000) pointPathMeters += d;
  }
  totalDistanceMeters = Math.max(totalDistanceMeters, Math.round(pointPathMeters));

  return {
    segments,
    summary: {
      pointCount: points.length,
      visitCount,
      tripCount,
      totalDistanceMeters,
      movingDurationMs,
      visitDurationMs,
      latestPoint: points[points.length - 1],
    },
  };
}

/**
 * Builds day index metadata across all stored points.
 */
function buildDayIndex(points, tzOffsetMinutes = null) {
  const byDay = new Map();
  const sorted = [...points].sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
  );

  for (const pt of sorted) {
    const key = toDateKey(pt.timestamp, tzOffsetMinutes);
    if (!byDay.has(key)) {
      byDay.set(key, []);
    }
    byDay.get(key).push(pt);
  }

  const days = [];
  for (const [date, pts] of byDay.entries()) {
    let dist = 0;
    for (let i = 1; i < pts.length; i++) {
      dist += haversineDistance(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng);
    }
    days.push({
      date,
      pointCount: pts.length,
      distanceMeters: Math.round(dist),
      firstTimestamp: pts[0].timestamp,
      lastTimestamp: pts[pts.length - 1].timestamp,
    });
  }

  return days.sort((a, b) => b.date.localeCompare(a.date));
}

function toGeoJSON(points, segments) {
  const features = [];

  for (const seg of segments) {
    if (seg.type === 'visit') {
      features.push({
        type: 'Feature',
        geometry: {
          type: 'Point',
          coordinates: [seg.lng, seg.lat],
        },
        properties: {
          featureType: 'visit',
          label: seg.label,
          category: seg.category,
          address: seg.address,
          accuracy: seg.accuracy,
          startTime: seg.startTime,
          endTime: seg.endTime,
          durationMs: seg.durationMs,
          pointCount: seg.pointCount,
        },
      });
    } else if (seg.type === 'trip') {
      features.push({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: seg.points.map((p) => [p.lng, p.lat]),
        },
        properties: {
          featureType: 'trip',
          mode: seg.mode,
          distanceMeters: seg.distanceMeters,
          avgSpeedKmh: seg.avgSpeedKmh,
          startTime: seg.startTime,
          endTime: seg.endTime,
          durationMs: seg.durationMs,
        },
      });
    }
  }

  if (features.length === 0 && points.length > 0) {
    for (const p of points) {
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
        properties: {
          timestamp: p.timestamp,
          accuracy: p.accuracy,
          source: p.source,
          label: p.label,
        },
      });
    }
  }

  return {
    type: 'FeatureCollection',
    features,
  };
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toGPX(points, name = 'GeoTimeline Export') {
  const sorted = [...points].sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
  );
  const trkpts = sorted
    .map((p) => {
      const ele = p.altitude !== null ? `<ele>${p.altitude}</ele>` : '';
      const nm = p.label ? `<name>${escapeXml(p.label)}</name>` : '';
      return `      <trkpt lat="${p.lat}" lon="${p.lng}">${ele}<time>${p.timestamp}</time>${nm}</trkpt>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="GeoTimeline" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${escapeXml(name)}</name>
    <time>${new Date().toISOString()}</time>
  </metadata>
  <trk>
    <name>${escapeXml(name)}</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>
`;
}

function escapeCsvCell(val) {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function toCSV(points, pins = []) {
  const sorted = [...points].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const lines = [
    'Type,Name,Date,Timestamp,Latitude,Longitude,Accuracy_m,Altitude_m,Speed_kmh,Address,Google_Maps_URL',
  ];
  for (const pin of pins) {
    lines.push(
      [
        'Pinned Location',
        pin.name || 'Pin',
        toDateKey(pin.timestamp),
        pin.timestamp || '',
        pin.lat,
        pin.lng,
        pin.accuracy ?? '',
        pin.altitude ?? '',
        '',
        pin.address || '',
        `https://www.google.com/maps?q=${pin.lat},${pin.lng}`,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  for (const p of sorted) {
    const speedKmh = p.speed !== null && p.speed !== undefined ? (Number(p.speed) * 3.6).toFixed(1) : '';
    lines.push(
      [
        'Tracked Fix',
        p.label || p.source || 'gps',
        toDateKey(p.timestamp),
        p.timestamp || '',
        p.lat,
        p.lng,
        p.accuracy ?? '',
        p.altitude ?? '',
        speedKmh,
        p.address || '',
        `https://www.google.com/maps?q=${p.lat},${p.lng}`,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function toExcelXml(points, pins = [], title = 'GeoTimeline Export') {
  const sorted = [...points].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const cell = (val, type = 'String', styleId = '') => {
    const styleAttr = styleId ? ` ss:StyleID="${styleId}"` : '';
    if (type === 'Number' && Number.isFinite(Number(val))) {
      return `<Cell${styleAttr}><Data ss:Type="Number">${Number(val)}</Data></Cell>`;
    }
    return `<Cell${styleAttr}><Data ss:Type="String">${escapeXml(val === null || val === undefined ? '' : String(val))}</Data></Cell>`;
  };
  const headerRow = (cols) => `<Row>${cols.map((c) => cell(c, 'String', 'Header')).join('')}</Row>`;

  const timelineRows = sorted
    .map((p) => {
      const speedKmh = p.speed !== null && p.speed !== undefined ? Number((Number(p.speed) * 3.6).toFixed(1)) : '';
      return `<Row>${[
        cell(toDateKey(p.timestamp)),
        cell(p.timestamp || ''),
        cell(p.lat, 'Number'),
        cell(p.lng, 'Number'),
        p.accuracy !== null && p.accuracy !== undefined ? cell(p.accuracy, 'Number') : cell(''),
        p.altitude !== null && p.altitude !== undefined ? cell(p.altitude, 'Number') : cell(''),
        speedKmh !== '' ? cell(speedKmh, 'Number') : cell(''),
        cell(p.address || ''),
        cell(`https://www.google.com/maps?q=${p.lat},${p.lng}`),
      ].join('')}</Row>`;
    })
    .join('\n');

  const pinRows = pins
    .map((pin) =>
      `<Row>${[
        cell(pin.name || 'Pin'),
        cell(pin.category || 'pin'),
        cell(toDateKey(pin.timestamp)),
        cell(pin.timestamp || ''),
        cell(pin.lat, 'Number'),
        cell(pin.lng, 'Number'),
        cell(pin.address || ''),
        cell(`https://www.google.com/maps?q=${pin.lat},${pin.lng}`),
      ].join('')}</Row>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
  xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <DocumentProperties xmlns="urn:schemas-microsoft-com:office:office">
    <Title>${escapeXml(title)}</Title>
  </DocumentProperties>
  <Styles>
    <Style ss:ID="Header">
      <Font ss:Bold="1" ss:Color="#FFFFFF"/>
      <Interior ss:Color="#1E3A8A" ss:Pattern="Solid"/>
    </Style>
  </Styles>
  <Worksheet ss:Name="Coordinate Timeline">
    <Table>
      ${headerRow(['Date', 'Timestamp', 'Latitude', 'Longitude', 'Accuracy (m)', 'Altitude (m)', 'Speed (km/h)', 'Address', 'Google Maps URL'])}
      ${timelineRows}
    </Table>
  </Worksheet>
  <Worksheet ss:Name="Pinned Locations">
    <Table>
      ${headerRow(['Name', 'Category', 'Date', 'Timestamp', 'Latitude', 'Longitude', 'Address', 'Google Maps URL'])}
      ${pinRows}
    </Table>
  </Worksheet>
</Workbook>
`;
}

function toKML(points, pins = [], name = 'GeoTimeline Export') {
  const sorted = [...points].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const coordsText = sorted.map((p) => `${p.lng},${p.lat},${p.altitude || 0}`).join(' ');
  const pinPlacemarks = pins
    .map(
      (pin) => `    <Placemark>
      <name>${escapeXml(pin.name || 'Pinned Spot')}</name>
      <description>${escapeXml(`${pin.timestamp || ''} | ${pin.address || ''}`)}</description>
      <Point><coordinates>${pin.lng},${pin.lat},${pin.altitude || 0}</coordinates></Point>
    </Placemark>`
    )
    .join('\n');
  const fixPlacemarks = sorted
    .map(
      (p, idx) => `    <Placemark>
      <name>${escapeXml(p.label || `Fix #${idx + 1} (${p.timestamp || ''})`)}</name>
      <description>${escapeXml(p.address || `${p.lat}, ${p.lng}`)}</description>
      <Point><coordinates>${p.lng},${p.lat},${p.altitude || 0}</coordinates></Point>
    </Placemark>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>${escapeXml(name)}</name>
    ${coordsText ? `<Placemark><name>Tracked Route</name><LineString><coordinates>${coordsText}</coordinates></LineString></Placemark>` : ''}
${pinPlacemarks}
${fixPlacemarks}
  </Document>
</kml>
`;
}

module.exports = {
  haversineDistance,
  formatDMS,
  validatePoint,
  toDateKey,
  placeGridKey,
  segmentTimeline,
  buildDayIndex,
  toGeoJSON,
  toGPX,
  toCSV,
  toExcelXml,
  toKML,
};
