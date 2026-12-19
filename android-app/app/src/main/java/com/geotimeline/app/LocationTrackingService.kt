package com.geotimeline.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

class LocationTrackingService : Service(), LocationListener {

    private var locationManager: LocationManager? = null
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private var tickFuture: ScheduledFuture<*>? = null
    @Volatile
    private var latestLocation: Location? = null
    @Volatile
    private var lastUploadedLocation: Location? = null
    @Volatile
    private var lastUploadedAtMs: Long = 0L
    @Volatile
    private var lastAppliedInteractive: Boolean = true

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
        locationManager = getSystemService(Context.LOCATION_SERVICE) as LocationManager
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopTrackingAndSelf()
            return START_NOT_STICKY
        }

        val session = SessionStore.load(this)
        if (!session.trackingActive || session.userId.isBlank()) {
            stopTrackingAndSelf()
            return START_NOT_STICKY
        }

        val notification = buildNotification(session)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
        } else {
            startForeground(NOTIF_ID, notification)
        }

        startLocationUpdates(session.trackIntervalSec)
        scheduleExactTicker(session.trackIntervalSec)
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        val session = SessionStore.load(this)
        if (session.trackingActive && session.userId.isNotBlank()) {
            scheduleRestartAlarm()
        }
        super.onTaskRemoved(rootIntent)
    }

    private fun scheduleRestartAlarm() {
        val restartIntent = Intent(applicationContext, BootReceiver::class.java).apply {
            action = BootReceiver.ACTION_RESTART_TRACKING
        }
        val pi = PendingIntent.getBroadcast(
            applicationContext,
            4005,
            restartIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val am = getSystemService(Context.ALARM_SERVICE) as? android.app.AlarmManager ?: return
        val triggerAt = android.os.SystemClock.elapsedRealtime() + 1200L
        am.setAndAllowWhileIdle(android.app.AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
    }

    private fun isDeviceInteractive(): Boolean {
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return true
        return pm.isInteractive
    }

    private fun startLocationUpdates(intervalSec: Int) {
        val lm = locationManager ?: return
        val hasFine = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val hasCoarse = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        if (!hasFine && !hasCoarse) return

        val interactive = isDeviceInteractive()
        lastAppliedInteractive = interactive
        // Battery-optimized cadence: adaptive distance filter + relaxed polling when screen is off
        val gpsMinMs = if (interactive) {
            (intervalSec.coerceIn(1, 3600) * 1000L).coerceAtLeast(3000L)
        } else {
            (intervalSec.coerceIn(1, 3600) * 1000L).coerceAtLeast(15000L)
        }
        val gpsMinDistM = if (interactive) 3f else 12f
        val netMinMs = gpsMinMs.coerceAtLeast(30000L)

        try {
            lm.removeUpdates(this)
            if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, gpsMinMs, gpsMinDistM, this, Looper.getMainLooper())
            }
            if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, netMinMs, 15f, this, Looper.getMainLooper())
            }
            val lastGps = lm.getLastKnownLocation(LocationManager.GPS_PROVIDER)
            val lastNet = lm.getLastKnownLocation(LocationManager.NETWORK_PROVIDER)
            latestLocation = chooseBetterLocation(lastGps, lastNet)
        } catch (_: SecurityException) {
            // Permission revoked externally
        }
    }

    private fun scheduleExactTicker(intervalSec: Int) {
        tickFuture?.cancel(false)
        val period = intervalSec.coerceIn(1, 3600).toLong().coerceAtLeast(5L)
        tickFuture = scheduler.scheduleWithFixedDelay({
            runCatching { emitCurrentFix() }
        }, 2L, period, TimeUnit.SECONDS)
    }

    private fun emitCurrentFix() {
        val session = SessionStore.load(this)
        if (!session.trackingActive || session.userId.isBlank()) return

        // Dynamically re-tune hardware listener when screen wakes/sleeps to save battery
        val interactive = isDeviceInteractive()
        if (interactive != lastAppliedInteractive) {
            startLocationUpdates(session.trackIntervalSec)
        }

        val lm = locationManager
        var loc = latestLocation
        if (lm != null) {
            val gps = runCatching { lm.getLastKnownLocation(LocationManager.GPS_PROVIDER) }.getOrNull()
            val net = runCatching { lm.getLastKnownLocation(LocationManager.NETWORK_PROVIDER) }.getOrNull()
            loc = chooseBetterLocation(loc, chooseBetterLocation(gps, net))
        }
        val fix = loc ?: return
        latestLocation = fix

        // Skip redundant network uploads if stationary (< 4m move and uploaded within last 30s)
        val nowMs = System.currentTimeMillis()
        val prevUp = lastUploadedLocation
        val heartbeatMs = (session.trackIntervalSec.coerceIn(1, 3600) * 1000L).coerceAtLeast(if (interactive) 12000L else 45000L)
        if (prevUp != null && prevUp.distanceTo(fix) < 4f && (nowMs - lastUploadedAtMs) < heartbeatMs) {
            return
        }

        val body = JSONObject().apply {
            put("lat", fix.latitude)
            put("lng", fix.longitude)
            if (fix.hasAccuracy()) put("accuracy", fix.accuracy.toDouble())
            if (fix.hasAltitude()) put("altitude", fix.altitude)
            if (fix.hasSpeed()) put("speed", fix.speed.toDouble())
            if (fix.hasBearing()) put("heading", fix.bearing.toDouble())
            put("userId", session.userId)
            put("userName", session.userName)
            put("intervalSec", session.trackIntervalSec)
            put("exactTick", true)
            put("source", "gps")
            put("timestamp", Instant.now().toString())
        }

        val url = URL("${session.apiBaseUrl}/api/points")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 6000
            readTimeout = 6000
            doOutput = true
            setRequestProperty("Content-Type", "application/json")
        }
        try {
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                writer.write(body.toString())
            }
            val code = conn.responseCode
            if (code in 200..299) {
                lastUploadedLocation = fix
                lastUploadedAtMs = nowMs
                val txt = conn.inputStream.bufferedReader().use { it.readText() }
                if (txt.contains("\"paused\":true")) {
                    stopTrackingAndSelf()
                }
            }
        } finally {
            conn.disconnect()
        }
    }

    private fun chooseBetterLocation(a: Location?, b: Location?): Location? {
        if (a == null) return b
        if (b == null) return a
        val timeDelta = b.time - a.time
        if (timeDelta > 15_000) return b
        if (timeDelta < -15_000) return a
        return if (b.hasAccuracy() && a.hasAccuracy() && b.accuracy <= a.accuracy) b else if (timeDelta >= 0) b else a
    }

    override fun onLocationChanged(location: Location) {
        latestLocation = chooseBetterLocation(latestLocation, location)
    }

    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    override fun onProviderEnabled(provider: String) {}
    override fun onProviderDisabled(provider: String) {}

    private fun stopTrackingAndSelf() {
        tickFuture?.cancel(true)
        runCatching { locationManager?.removeUpdates(this) }
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        tickFuture?.cancel(true)
        scheduler.shutdownNow()
        runCatching { locationManager?.removeUpdates(this) }
        super.onDestroy()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "GeoTimeline Live Tracking",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Keeps exact GPS coordinate tracking active in the background."
                setShowBadge(false)
            }
            val nm = getSystemService(NotificationManager::class.java)
            nm?.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(session: TrackerSession): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("GeoTimeline • Active")
            .setContentText("Recording timeline for ${session.userName.ifBlank { "your account" }}")
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openIntent)
            .build()
    }

    companion object {
        private const val CHANNEL_ID = "geotimeline_bg_gps"
        private const val NOTIF_ID = 3005
        const val ACTION_START = "com.geotimeline.app.ACTION_START"
        const val ACTION_STOP = "com.geotimeline.app.ACTION_STOP"

        fun syncServiceState(context: Context, session: TrackerSession) {
            val intent = Intent(context, LocationTrackingService::class.java)
            if (session.trackingActive && session.userId.isNotBlank()) {
                intent.action = ACTION_START
                ContextCompat.startForegroundService(context, intent)
            } else {
                intent.action = ACTION_STOP
                context.startService(intent)
            }
        }
    }
}
