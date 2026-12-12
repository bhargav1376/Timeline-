const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { TimelineStorage } = require('./storage');
const { validatePoint, formatDMS, haversineDistance } = require('./timelineEngine');

const ROOT_DIR = path.join(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT_DIR, 'output');
const LATEST_FILE = path.join(OUTPUT_DIR, 'coordinates-latest.json');
const CSV_FILE = path.join(OUTPUT_DIR, 'coordinates-log.csv');
const JSONL_FILE = path.join(OUTPUT_DIR, 'coordinates-log.jsonl');
const DATA_FILE = process.env.DATA_FILE || path.join(ROOT_DIR, 'data', 'timeline.json');

const INTERVAL_MS = Math.max(1000, Number(process.env.TRACKER_INTERVAL_MS || 2000));
const MIN_MOVE_METERS = Math.max(0, Number(process.env.TRACKER_MIN_MOVE_METERS ?? 0));
const HEARTBEAT_MS = Math.max(10000, Number(process.env.TRACKER_HEARTBEAT_MS || 60000));
const API_BASE = process.env.TIMELINE_API_URL || `http://127.0.0.1:${process.env.PORT || 3005}`;

function ensureOutputFiles() {
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }
  if (!fs.existsSync(CSV_FILE)) {
    fs.writeFileSync(
      CSV_FILE,
      'timestamp,lat,lng,accuracy_m,altitude_m,speed_mps,dms,google_maps_url\n',
      'utf8'
    );
  }
}

function safeWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${targetPath}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
      fs.writeFileSync(targetPath, content, 'utf8');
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

function writeLatestJson(record) {
  const payload = {
    lat: record.lat,
    lng: record.lng,
    accuracy: record.accuracy,
    altitude: record.altitude,
    speed: record.speed,
    address: record.address || '',
    dms: formatDMS(record.lat, record.lng),
    googleMapsUrl: `https://www.google.com/maps?q=${record.lat},${record.lng}`,
    timestamp: record.timestamp,
    source: record.source,
  };
  safeWriteFileSync(LATEST_FILE, JSON.stringify(payload, null, 2));
  return payload;
}

function appendLogFiles(payload) {
  const csvRow = [
    payload.timestamp,
    payload.lat,
    payload.lng,
    payload.accuracy ?? '',
    payload.altitude ?? '',
    payload.speed ?? '',
    `"${payload.dms.replace(/"/g, '""')}"`,
    payload.googleMapsUrl,
  ].join(',');

  fs.appendFileSync(CSV_FILE, `${csvRow}\n`, 'utf8');
  fs.appendFileSync(JSONL_FILE, `${JSON.stringify(payload)}\n`, 'utf8');
}

function hasPositionChanged(prev, next, minMoveMeters = MIN_MOVE_METERS) {
  if (!prev) return true;
  if (minMoveMeters <= 0) {
    return prev.lat !== next.lat || prev.lng !== next.lng;
  }
  return haversineDistance(prev.lat, prev.lng, next.lat, next.lng) >= minMoveMeters;
}

async function syncToTimelineServer(point, storageInstance = null) {
  if (storageInstance) {
    storageInstance.addPoint(point);
    if (typeof storageInstance.hasCloudStore === 'function' && storageInstance.hasCloudStore()) {
      await storageInstance.flushToCloud();
    }
    return true;
  }
  try {
    const resp = await fetch(`${API_BASE}/api/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(point),
    });
    if (resp.ok) return true;
  } catch {
    // Server may not be running; fall back to local storage file
  }
  const storage = new TimelineStorage(DATA_FILE);
  storage.addPoint(point);
  return false;
}

function parseWatcherLine(line) {
  try {
    const raw = JSON.parse(line);
    if (!raw || raw.error || raw.lat === null || raw.lng === null) return null;
    const { point, error } = validatePoint({
      lat: raw.lat,
      lng: raw.lng,
      accuracy: raw.accuracy,
      altitude: raw.altitude,
      speed: raw.speed,
      heading: raw.course,
      timestamp: raw.timestamp || new Date().toISOString(),
      source: 'gps',
      label: '',
    });
    if (error) return null;
    return point;
  } catch {
    return null;
  }
}

/**
 * Starts a long-lived Windows GeoCoordinateWatcher PowerShell process
 * that emits JSON coordinate lines whenever the position updates or on interval,
 * recording every slight change in latitude or longitude immediately.
 */
function startWindowsLocationTracker(options = {}) {
  const storageInstance = options.storage || null;
  const enrichPoint = typeof options.enrichPoint === 'function' ? options.enrichPoint : null;
  const minMoveMeters = options.minMoveMeters ?? MIN_MOVE_METERS;
  const intervalMs = options.intervalMs ?? INTERVAL_MS;
  const standalone = options.standalone ?? (require.main === module);

  ensureOutputFiles();

  const psScript = `
$useWinRt = $false
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Devices.Geolocation.Geolocator, Windows.Devices.Geolocation, ContentType=WindowsRuntime]
  $geo = New-Object Windows.Devices.Geolocation.Geolocator
  $geo.DesiredAccuracy = [Windows.Devices.Geolocation.PositionAccuracy]::High
  $geo.DesiredAccuracyInMeters = 1
  $geo.MovementThreshold = 0
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod
  })[0].MakeGenericMethod([Windows.Devices.Geolocation.Geoposition])
  $useWinRt = $true
} catch {
  $useWinRt = $false
}

$intervalMs = ${Math.max(1000, Number(intervalMs))}

if ($useWinRt) {
  while ($true) {
    try {
      $op = $geo.GetGeopositionAsync([TimeSpan]::FromSeconds(0), [TimeSpan]::FromSeconds(8))
      $task = $asTask.Invoke($null, @($op))
      $pos = $task.GetAwaiter().GetResult()
      $c = $pos.Coordinate
      $p = $c.Point.Position
      if (-not [double]::IsNaN($p.Latitude) -and -not [double]::IsNaN($p.Longitude)) {
        $obj = @{
          lat = [Math]::Round($p.Latitude, 7)
          lng = [Math]::Round($p.Longitude, 7)
          accuracy = if ($c.Accuracy -ne $null -and -not [double]::IsNaN($c.Accuracy)) { [Math]::Round($c.Accuracy, 1) } else { $null }
          altitude = if ($p.Altitude -ne $null -and -not [double]::IsNaN($p.Altitude)) { [Math]::Round($p.Altitude, 1) } else { $null }
          speed = if ($c.Speed -ne $null -and -not [double]::IsNaN($c.Speed)) { [Math]::Round($c.Speed, 2) } else { $null }
          course = if ($c.Heading -ne $null -and -not [double]::IsNaN($c.Heading)) { [Math]::Round($c.Heading, 1) } else { $null }
          timestamp = [DateTime]::UtcNow.ToString("o")
          status = $c.PositionSource.ToString()
        }
        Write-Output ($obj | ConvertTo-Json -Compress)
      }
    } catch {
      # Retry on next cycle
    }
    [Console]::Out.Flush()
    Start-Sleep -Milliseconds $intervalMs
  }
} else {
  Add-Type -AssemblyName System.Device
  $watcher = New-Object System.Device.Location.GeoCoordinateWatcher([System.Device.Location.GeoPositionAccuracy]::High)
  $watcher.MovementThreshold = 0
  $watcher.Start()
  while ($true) {
    $pos = $watcher.Position
    $loc = $pos.Location
    if ($loc -ne $null -and -not $loc.IsUnknown -and -not [double]::IsNaN($loc.Latitude) -and -not [double]::IsNaN($loc.Longitude)) {
      $obj = @{
        lat = [Math]::Round($loc.Latitude, 7)
        lng = [Math]::Round($loc.Longitude, 7)
        accuracy = if ([double]::IsNaN($loc.HorizontalAccuracy)) { $null } else { [Math]::Round($loc.HorizontalAccuracy, 1) }
        altitude = if ([double]::IsNaN($loc.Altitude)) { $null } else { [Math]::Round($loc.Altitude, 1) }
        speed = if ([double]::IsNaN($loc.Speed)) { $null } else { [Math]::Round($loc.Speed, 2) }
        course = if ([double]::IsNaN($loc.Course)) { $null } else { [Math]::Round($loc.Course, 1) }
        timestamp = [DateTime]::UtcNow.ToString("o")
        status = $watcher.Status.ToString()
      }
      Write-Output ($obj | ConvertTo-Json -Compress)
    } elseif ($watcher.Permission -eq [System.Device.Location.GeoPositionPermission]::Denied) {
      Write-Output '{"error":"PERMISSION_DENIED"}'
    }
    [Console]::Out.Flush()
    Start-Sleep -Milliseconds $intervalMs
  }
}
`;

  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let buffer = '';
  let lastAppended = null;
  let lastAppendTime = 0;

  child.stdout.on('data', async (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.includes('PERMISSION_DENIED')) {
        console.error('[LiveTracker] Windows Location permission denied.');
        continue;
      }

      const point = parseWatcherLine(line);
      if (!point) continue;

      // Guard against sudden coarse IP fallback spikes when we already have an accurate fix
      const now = Date.now();
      if (
        lastAppended &&
        lastAppended.accuracy !== null &&
        lastAppended.accuracy <= 150 &&
        point.accuracy !== null &&
        point.accuracy > 500 &&
        now - lastAppendTime < 60000
      ) {
        continue;
      }

      const changed = hasPositionChanged(lastAppended, point, minMoveMeters);

      if (changed || now - lastAppendTime >= HEARTBEAT_MS) {
        const activeStorage = storageInstance || new TimelineStorage(DATA_FILE);
        const hostUserId = typeof activeStorage.getHostUserId === 'function' ? activeStorage.getHostUserId() : '';
        const hostUser = hostUserId && typeof activeStorage.getUser === 'function' ? activeStorage.getUser(hostUserId) : null;
        if (hostUser) {
          if (
            typeof activeStorage.isUserTrackingActive === 'function' &&
            !activeStorage.isUserTrackingActive(hostUser.id)
          ) {
            continue;
          }
          point.userId = hostUser.id;
          point.userName = hostUser.name;
        } else if (
          typeof activeStorage.isUserTrackingActive === 'function' &&
          !activeStorage.isUserTrackingActive('local_host')
        ) {
          continue;
        }
        if (enrichPoint) {
          try {
            await enrichPoint(point);
          } catch {
            // Best-effort enrichment
          }
        }
        const enrichedPayload = writeLatestJson(point);
        appendLogFiles(enrichedPayload);
        await syncToTimelineServer(point, storageInstance);
        lastAppended = point;
        lastAppendTime = now;
        console.log(
          `[${enrichedPayload.timestamp}] Saved ${changed ? 'change' : 'heartbeat'}: lat=${enrichedPayload.lat}, lng=${enrichedPayload.lng} (±${enrichedPayload.accuracy ?? '?'}m)`
        );
      } else {
        writeLatestJson(point);
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    const msg = chunk.toString('utf8').trim();
    if (msg) console.error(`[LiveTracker stderr] ${msg}`);
  });

  child.on('exit', (code) => {
    console.log(`[LiveTracker] Watcher exited with code ${code}`);
  });

  if (standalone) {
    const shutdown = () => {
      child.kill();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  console.log(`Live coordinate tracker started (interval=${intervalMs}ms, minMove=${minMoveMeters}m)`);
  return child;
}

if (require.main === module) {
  startWindowsLocationTracker({ standalone: true });
}

module.exports = {
  startWindowsLocationTracker,
  parseWatcherLine,
  hasPositionChanged,
  ensureOutputFiles,
  writeLatestJson,
  appendLogFiles,
  OUTPUT_DIR,
  LATEST_FILE,
  CSV_FILE,
  JSONL_FILE,
};
