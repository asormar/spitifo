package dev.spitifo

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.util.Log

/**
 * Replacing the app kills it, and the system installer does not bring it back.
 * The new version gets `MY_PACKAGE_REPLACED`: if (and only if) the update was
 * started from inside the app ([UpdateInstaller] leaves a short-lived flag),
 * open it again. Android 10+ may refuse an Activity started from the
 * background, so a notification ("toca para abrirla") goes up as well; the
 * Activity takes it down when it opens ([cancelNotice]).
 */
class UpdateRelauncher : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        if (!UpdateInstaller.takeRelaunchFlag(context)) return
        Log.i(TAG, "updated from the app: opening it again")
        val open = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(open)
        } catch (e: Exception) {
            Log.w(TAG, "cannot open the app from the background", e)
        }
        notice(context, open)
    }

    private fun notice(context: Context, open: Intent) {
        if (context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "Actualizaciones", NotificationManager.IMPORTANCE_HIGH),
        )
        val tap = PendingIntent.getActivity(
            context, 0, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        manager.notify(
            NOTICE_ID,
            Notification.Builder(context, CHANNEL)
                .setContentTitle("spitifo se ha actualizado")
                .setContentText("Toca para abrirla")
                .setSmallIcon(R.drawable.ic_stat_music)
                .setContentIntent(tap)
                .setAutoCancel(true)
                .build(),
        )
    }

    companion object {
        private const val TAG = "SpitifoUpdate"
        private const val CHANNEL = "update"
        private const val NOTICE_ID = 4100

        /** The Activity is up: the "open it" notice is no longer needed. */
        fun cancelNotice(context: Context) {
            context.getSystemService(NotificationManager::class.java)?.cancel(NOTICE_ID)
        }
    }
}
