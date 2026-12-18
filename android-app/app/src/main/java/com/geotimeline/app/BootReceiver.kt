package com.geotimeline.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action == Intent.ACTION_BOOT_COMPLETED || action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            val session = SessionStore.load(context)
            if (session.trackingActive && session.userId.isNotBlank()) {
                LocationTrackingService.syncServiceState(context, session)
            }
        }
    }
}
