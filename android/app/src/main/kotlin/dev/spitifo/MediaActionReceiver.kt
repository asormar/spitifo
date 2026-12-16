package dev.spitifo

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Widget transport and toggle buttons arrive here (see
 * [PlaybackService.actionIntent]) and are handed to the running Activity's page
 * through [MediaActionRelay]. It is a broadcast on purpose: a widget tap can
 * start the app's foreground service on Android 12+, but a plain service start
 * from the background can be refused. With no Activity alive the action is
 * dropped and the widgets are painted "closed", which only offers to open it.
 */
class MediaActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = PlaybackService.pageAction(intent.action) ?: return
        if (MediaActionRelay.hasPage) MediaActionRelay.dispatch(action) else PlayerWidgets.closed(context)
    }
}
