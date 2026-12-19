package com.geotimeline.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private var userRequestedLocationPerm = false
    private var locationReceiverRegistered = false

    private val locationProviderReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            notifyLocationStateToWeb()
        }
    }

    private val foregroundPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val wasUserTriggered = userRequestedLocationPerm
        userRequestedLocationPerm = false
        val fineGranted = results[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        if (fineGranted || hasAnyLocationPermission()) {
            ensureBackgroundPermissionOnce()
            val session = SessionStore.load(this)
            if (session.trackingActive && session.userId.isNotBlank()) {
                LocationTrackingService.syncServiceState(this, session)
            }
            if (isDeviceLocationEnabled()) {
                runCatching { webView.evaluateJavascript("window.__onNativeLocationGranted && window.__onNativeLocationGranted();", null) }
            }
        } else if (wasUserTriggered) {
            val canShowRationale =
                ActivityCompat.shouldShowRequestPermissionRationale(this, Manifest.permission.ACCESS_FINE_LOCATION) ||
                    ActivityCompat.shouldShowRequestPermissionRationale(this, Manifest.permission.ACCESS_COARSE_LOCATION)
            if (!canShowRationale) {
                openAppPermissionSettings()
            }
        }
        notifyLocationStateToWeb()
    }

    private val backgroundPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {
        // Done without forcing battery settings screen on launch
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.setGeolocationEnabled(true)
            settings.mediaPlaybackRequiresUserGesture = false
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            addJavascriptInterface(NativeBridge(), "GeoTimelineNative")

            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)

            setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
                runCatching {
                    val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
                    val request = DownloadManager.Request(Uri.parse(url)).apply {
                        if (!mimeType.isNullOrBlank()) setMimeType(mimeType)
                        addRequestHeader("User-Agent", userAgent)
                        val cookie = CookieManager.getInstance().getCookie(url)
                        if (!cookie.isNullOrBlank()) addRequestHeader("Cookie", cookie)
                        setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                        setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                    }
                    val dm = getSystemService(DOWNLOAD_SERVICE) as? DownloadManager
                    dm?.enqueue(request)
                }.onFailure {
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                }
            }

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val url = request?.url?.toString() ?: return false
                    if (url.startsWith(BuildConfig.APP_BASE_URL)) return false
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                    return true
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    notifyLocationStateToWeb()
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onGeolocationPermissionsShowPrompt(
                    origin: String?,
                    callback: GeolocationPermissions.Callback?
                ) {
                    val hasLoc = hasAnyLocationPermission()
                    if (!hasLoc) requestForegroundPermissions()
                    callback?.invoke(origin, hasLoc, true)
                }
            }
        }

        setContentView(webView)
        webView.loadUrl("${BuildConfig.APP_BASE_URL}/")

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    moveTaskToBack(true)
                }
            }
        })

        requestForegroundPermissions()
    }

    override fun onStart() {
        super.onStart()
        if (!locationReceiverRegistered) {
            val filter = IntentFilter(LocationManager.PROVIDERS_CHANGED_ACTION).apply {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    addAction(LocationManager.MODE_CHANGED_ACTION)
                }
            }
            ContextCompat.registerReceiver(
                this,
                locationProviderReceiver,
                filter,
                ContextCompat.RECEIVER_EXPORTED
            )
            locationReceiverRegistered = true
        }
    }

    override fun onResume() {
        super.onResume()
        notifyLocationStateToWeb()
    }

    override fun onStop() {
        if (locationReceiverRegistered) {
            runCatching { unregisterReceiver(locationProviderReceiver) }
            locationReceiverRegistered = false
        }
        super.onStop()
    }

    private fun isDeviceLocationEnabled(): Boolean {
        val lm = getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return false
        return LocationManagerCompat.isLocationEnabled(lm)
    }

    private fun notifyLocationStateToWeb() {
        if (!::webView.isInitialized) return
        val permOk = hasAnyLocationPermission()
        val gpsOn = isDeviceLocationEnabled()
        runCatching {
            webView.post {
                webView.evaluateJavascript(
                    "window.__onNativeLocationStateChanged && window.__onNativeLocationStateChanged($permOk, $gpsOn);",
                    null
                )
            }
        }
    }

    private fun openDeviceLocationSettings() {
        runCatching {
            startActivity(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS))
        }.onFailure {
            openAppPermissionSettings()
        }
    }

    private fun openAppPermissionSettings() {
        runCatching {
            startActivity(
                Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName")
                )
            )
        }
    }

    private fun hasAnyLocationPermission(): Boolean {
        val fine = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.ACCESS_FINE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        val coarse = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.ACCESS_COARSE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        return fine || coarse
    }

    private fun requestForegroundPermissions() {
        val perms = mutableListOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            perms.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        val missing = perms.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) {
            foregroundPermLauncher.launch(missing.toTypedArray())
        } else {
            ensureBackgroundPermissionOnce()
        }
    }

    private fun ensureBackgroundPermissionOnce() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        val hasBg = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.ACCESS_BACKGROUND_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        if (hasBg) return
        val prefs = getSharedPreferences("geotimeline_native_prefs", MODE_PRIVATE)
        if (prefs.getBoolean("asked_bg_perm", false)) return
        prefs.edit().putBoolean("asked_bg_perm", true).apply()

        AlertDialog.Builder(this)
            .setTitle("Background Timeline Tracking")
            .setMessage("To record your timeline when the app is closed, choose \"Allow all the time\" on the next screen.")
            .setPositiveButton("Allow") { _, _ ->
                backgroundPermLauncher.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
            }
            .setNegativeButton("Not now", null)
            .show()
    }

    inner class NativeBridge {
        @JavascriptInterface
        fun syncSession(jsonStr: String) {
            val session = SessionStore.saveFromJson(this@MainActivity, jsonStr)
            LocationTrackingService.syncServiceState(this@MainActivity, session)
        }

        @JavascriptInterface
        fun isNativeApp(): Boolean = true

        @JavascriptInterface
        fun hasLocationPermission(): Boolean = hasAnyLocationPermission()

        @JavascriptInterface
        fun isLocationEnabled(): Boolean = isDeviceLocationEnabled()

        @JavascriptInterface
        fun openLocationSettings() {
            runOnUiThread { openDeviceLocationSettings() }
        }

        @JavascriptInterface
        fun requestLocationPermission() {
            runOnUiThread {
                if (hasAnyLocationPermission() && !isDeviceLocationEnabled()) {
                    openDeviceLocationSettings()
                } else {
                    userRequestedLocationPerm = true
                    requestForegroundPermissions()
                }
            }
        }
    }
}
