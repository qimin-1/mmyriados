package com.aitown.pixel.sensor

import android.content.Context
import android.content.Intent
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import com.aitown.pixel.queue.PendingEvent
import com.aitown.pixel.queue.TownDatabaseProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/**
 * Captures app notifications into the offline queue.
 *
 * `NotificationRelay` is the bound service the OS talks to; the name matters
 * because `PermissionInspector` checks `enabled_notification_listeners` against
 * this exact component.
 *
 * Only ongoing-clearable, non-system notifications with text are kept: a music
 * player's media session or a progress bar is noise, and the owner's own town
 * notifications must not be fed back as perception input.
 */
class NotificationRelay : NotificationListenerService() {

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        val notification = sbn ?: return
        if (!isWorthCollecting(notification)) return

        val extras = notification.notification.extras ?: return
        val title = extras.getCharSequence("android.title")?.toString().orEmpty()
        val body = extras.getCharSequence("android.text")?.toString().orEmpty()
        if (!SensorPolicy.isWorthQueueing(body) && !SensorPolicy.isWorthQueueing(title)) return

        val (safeBody, safeSender) = SensorPolicy.clamp(
            text = if (body.isNotBlank()) body else title,
            sender = notification.packageName.orEmpty(),
        )

        val occurredAt = notification.postTime
        val id = SensorPolicy.toIdempotencyId("APP_NOTIFY", safeSender, safeBody, occurredAt)

        val context = applicationContext
        CoroutineScope(Dispatchers.IO).launch {
            TownDatabaseProvider.get(context).pendingEvents().enqueue(
                PendingEvent(
                    idempotencyId = id,
                    category = "APP_NOTIFY",
                    sender = safeSender,
                    text = safeBody,
                    occurredAt = occurredAt,
                ),
            )
            /*
             * Same reason as the SMS receiver: a notification listener runs without a
             * visible activity, so the start has to be a foreground one.
             */
            EdgeUploaderService.startDrain(context)
        }
    }

    private fun isWorthCollecting(sbn: StatusBarNotification): Boolean {
        if (sbn.isOngoing) return false
        if (sbn.packageName == packageName) return false
        val flags = sbn.notification.flags
        // FLAG_GROUP_SUMMARY rows repeat their children; keep the children only.
        val isGroupSummary = flags and android.app.Notification.FLAG_GROUP_SUMMARY != 0
        return !isGroupSummary
    }
}
