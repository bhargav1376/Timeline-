package com.geotimeline.app

import android.content.Context
import org.json.JSONObject

data class TrackerSession(
    val apiBaseUrl: String,
    val userId: String,
    val userName: String,
    val trackingActive: Boolean,
    val trackIntervalSec: Int
)

object SessionStore {
    private const val PREFS = "geotimeline_native_session"
    private const val KEY_BASE_URL = "api_base_url"
    private const val KEY_USER_ID = "user_id"
    private const val KEY_USER_NAME = "user_name"
    private const val KEY_ACTIVE = "tracking_active"
    private const val KEY_INTERVAL = "track_interval_sec"

    fun saveFromJson(context: Context, jsonStr: String): TrackerSession {
        val obj = JSONObject(jsonStr)
        val baseUrl = obj.optString("apiBaseUrl", BuildConfig.APP_BASE_URL)
            .ifBlank { BuildConfig.APP_BASE_URL }
            .trimEnd('/')
        val userId = obj.optString("userId", "").trim()
        val userName = obj.optString("userName", "").trim()
        val trackingActive = obj.optBoolean("trackingActive", false) && userId.isNotEmpty()
        val rawInterval = obj.optInt("trackIntervalSec", 5)
        val intervalSec = rawInterval.coerceIn(1, 3600)

        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_BASE_URL, baseUrl)
            .putString(KEY_USER_ID, userId)
            .putString(KEY_USER_NAME, userName)
            .putBoolean(KEY_ACTIVE, trackingActive)
            .putInt(KEY_INTERVAL, intervalSec)
            .apply()

        return TrackerSession(baseUrl, userId, userName, trackingActive, intervalSec)
    }

    fun load(context: Context): TrackerSession {
        val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        return TrackerSession(
            apiBaseUrl = (p.getString(KEY_BASE_URL, BuildConfig.APP_BASE_URL) ?: BuildConfig.APP_BASE_URL).trimEnd('/'),
            userId = p.getString(KEY_USER_ID, "") ?: "",
            userName = p.getString(KEY_USER_NAME, "") ?: "",
            trackingActive = p.getBoolean(KEY_ACTIVE, false),
            trackIntervalSec = p.getInt(KEY_INTERVAL, 5).coerceIn(1, 3600)
        )
    }
}
