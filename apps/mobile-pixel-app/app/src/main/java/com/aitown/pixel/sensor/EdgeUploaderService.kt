package com.aitown.pixel.sensor

import android.app.Service
import android.content.Intent
import android.os.IBinder
import com.aitown.pixel.pairing.CredentialStore
import com.aitown.pixel.queue.PendingEvent
import com.aitown.pixel.queue.TownDatabaseProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Keeps `/ws/edge` open and drains the offline queue.
 *
 * The contract with the server is: send EDGE_EVENT, wait for EDGE_ACK with the
 * same `idempotencyId`, then delete the local row. A row that is never acked
 * stays queued, so a crash or a dead network cannot lose an event. Telemetry is
 * sent every 30s on the same socket.
 *
 * The credential is read from [CredentialStore]; nothing is compiled in.
 */
class EdgeUploaderService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val connected = AtomicBoolean(false)

    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    private var socket: WebSocket? = null
    private var deviceId: String = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_DRAIN) {
            scope.launch { drainOnce() }
            return START_STICKY
        }

        if (socket == null) connect()
        return START_STICKY
    }

    private fun connect() {
        val store = CredentialStore(applicationContext)
        val serverUrl = store.serverUrl
        val credential = store.credential
        val device = store.deviceId
        if (serverUrl.isNullOrBlank() || credential.isNullOrBlank() || device.isNullOrBlank()) {
            // Unpaired: nothing to connect to, and inventing a fallback host would
            // hide the fact that pairing never happened.
            stopSelf()
            return
        }
        deviceId = device

        val wsUrl = serverUrl.replaceFirst("http", "ws") + "/ws/edge"
        val request = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer " + credential)
            .build()

        socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                connected.set(true)
                webSocket.send(
                    JSONObject()
                        .put("type", "EDGE_HELLO")
                        .put("deviceId", deviceId)
                        .put("deviceType", "ANDROID_PIXEL_APP")
                        .put("version", VERSION)
                        .put("capabilities", org.json.JSONArray().put("telemetry").put("sms"))
                        .put("permissionHealth", JSONObject())
                        .toString(),
                )
                scope.launch { drainOnce() }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val frame = runCatching { JSONObject(text) }.getOrNull() ?: return
                if (frame.optString("type") == "EDGE_ACK") {
                    val id = frame.optString("idempotencyId")
                    if (id.isNotBlank()) {
                        scope.launch {
                            TownDatabaseProvider.get(applicationContext).pendingEvents().ack(id)
                        }
                    }
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                connected.set(false)
                socket = null
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                connected.set(false)
                socket = null
            }
        })

        scope.launch {
            while (isActive) {
                delay(TELEMETRY_INTERVAL_MS)
                sendTelemetry()
                if (!connected.get() && socket == null) connect()
            }
        }
    }

    private fun sendTelemetry() {
        val ws = socket ?: return
        if (!connected.get()) return
        val sample = sampleDeviceTelemetry(this)
        ws.send(
            JSONObject()
                .put("type", "EDGE_TELEMETRY")
                .put("deviceId", deviceId)
                .put("batteryPercent", sample.batteryPercent)
                .put("cpuPercent", sample.cpuPercent)
                .put("memoryUsedRatio", sample.memoryUsedRatio)
                .put("diskUsedRatio", sample.diskUsedRatio)
                .put("occurredAt", sample.occurredAt)
                .toString(),
        )
    }

    /** Sends every queued row once; acked rows are deleted by the listener. */
    private suspend fun drainOnce() {
        val ws = socket ?: return
        if (!connected.get()) return
        val dao = TownDatabaseProvider.get(applicationContext).pendingEvents()
        val batch = dao.peek(50)
        for (event in batch) {
            ws.send(toFrame(event))
        }
    }

    private fun toFrame(event: PendingEvent): String =
        JSONObject()
            .put("type", "EDGE_EVENT")
            .put("deviceId", deviceId)
            .put("idempotencyId", event.idempotencyId)
            .put("category", event.category)
            .put("sender", event.sender)
            .put("text", event.text)
            .put("occurredAt", java.time.Instant.ofEpochMilli(event.occurredAt).toString())
            .toString()

    override fun onDestroy() {
        socket?.close(1000, "service stopped")
        socket = null
        connected.set(false)
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        const val ACTION_DRAIN = "com.aitown.pixel.DRAIN"
        private const val VERSION = "0.2.0"
        private const val TELEMETRY_INTERVAL_MS = 30_000L

        fun start(context: android.content.Context) {
            context.startService(Intent(context, EdgeUploaderService::class.java))
        }
    }
}
