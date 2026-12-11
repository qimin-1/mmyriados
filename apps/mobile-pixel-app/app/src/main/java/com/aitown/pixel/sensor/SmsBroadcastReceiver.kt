package com.aitown.pixel.sensor

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony
import com.aitown.pixel.queue.PendingEvent
import com.aitown.pixel.queue.TownDatabaseProvider
import com.aitown.pixel.sensor.SensorPolicy.toIdempotencyId
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/**
 * Captures inbound SMS into the offline queue.
 *
 * The idempotency id is a hash of the message content plus its timestamp, so a
 * re-delivered broadcast collapses into one queued row, and the server (which
 * deduplicates on the same id) stores one archive row.
 *
 * The receiver never uploads directly: `EdgeUploader` drains the queue, which
 * keeps this callback short enough for the broadcast time limit.
 */
class SmsBroadcastReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return

        val messages = Telephony.Sms.Intents.getMessagesFromIntent(intent)
        if (messages.isEmpty()) return

        // `goAsync` belongs to BroadcastReceiver, not to Context.
        val pending = goAsync()
        val scope = CoroutineScope(Dispatchers.IO)
        scope.launch {
            try {
                val dao = TownDatabaseProvider.get(context).pendingEvents()
                for (parts in messages.groupBy { it.originatingAddress ?: "" }.values) {
                    val sender = parts.first().originatingAddress ?: ""
                    val text = parts.joinToString(separator = "") { it.messageBody ?: "" }
                    val at = parts.first().timestampMillis
                    if (text.isBlank()) continue
                    dao.enqueue(
                        PendingEvent(
                            idempotencyId = toIdempotencyId("SMS", sender, text, at),
                            category = "SMS",
                            sender = sender,
                            text = text,
                            occurredAt = at,
                        ),
                    )
                }
                /*
                 * A foreground start: an inbound SMS arrives while the app is in the
                 * background, and Android 13-15 reject a plain `startService` from there.
                 * This is the event the whole edge integration exists for, so it is the
                 * last place a background-start crash is acceptable.
                 */
                EdgeUploaderService.startDrain(context)
            } finally {
                pending.finish()
            }
        }
    }
}
