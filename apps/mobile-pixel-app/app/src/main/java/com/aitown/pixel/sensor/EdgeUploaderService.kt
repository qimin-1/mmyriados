package com.aitown.pixel.sensor

import android.app.Service
import android.content.Intent
import android.os.IBinder
import com.aitown.pixel.pairing.CredentialStore
import com.aitown.pixel.queue.PendingEvent
import com.aitown.pixel.queue.TownDatabaseProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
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

    /**
     * The single telemetry/heartbeat loop.
     *
     * `connect()` used to launch a fresh `while (isActive)` block on every call, and
     * nothing cancelled the previous one — each reconnect leaked another permanent
     * loop. Cancelled before a replacement is started, so there is exactly one.
     */
    private var telemetryJob: Job? = null

    /** Consecutive failed attempts; drives the backoff below. */
    private var attempt = 0

    /** Reconnect delay, doubling per failure up to [MAX_BACKOFF_MS]. */
    private var nextDelayMs = BACKOFF_BASE_MS

    /**
     * Set when the server rejects the credential (4001/4003).
     *
     * Retrying cannot fix a revoked or wrong credential, and retrying fast is what
     * floods the server. The service stops and the console says what to do instead.
     */
    private var fatalAuth = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_DRAIN) {
            scope.launch { drainOnce() }
            return START_STICKY
        }

        if (fatalAuth) {
            // Re-pairing rewrites the credential; until then there is nothing to retry.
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
                /*
                 * The upgrade says nothing about the credential — the server sends
                 * 101 before it validates. The backoff is reset on the first frame
                 * (below) or when the server keeps the socket open, not here.
                 */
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
                // A frame from the server is proof the handshake passed validation.
                attempt = 0
                nextDelayMs = BACKOFF_BASE_MS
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
                attempt += 1
                scheduleReconnect()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                connected.set(false)
                socket = null
                /*
                 * 4001/4003 mean the credential is missing or revoked. Retrying it is
                 * pointless and, at a fixed interval, is exactly the flood the server
                 * saw: stop and surface the reason instead.
                 */
                if (code == 4001 || code == 4003) {
                    fatalAuth = true
                    telemetryJob?.cancel()
                    telemetryJob = null
                    return
                }
                attempt += 1
                scheduleReconnect()
            }
        })

        startTelemetryLoop()
    }

    /**
     * Starts the one telemetry/heartbeat loop, replacing any existing one.
     *
     * A previous version launched this from `connect()` on every reconnect without
     * cancelling the old loop, so a service that reconnected N times ran N copies of
     * `sendTelemetry` for the rest of its life.
     */
    private fun startTelemetryLoop() {
        telemetryJob?.cancel()
        telemetryJob = scope.launch {
            while (isActive) {
                delay(TELEMETRY_INTERVAL_MS)
                sendTelemetry()
                if (!connected.get() && socket == null && !fatalAuth) connect()
            }
        }
    }

    /**
     * Schedules one reconnect with exponential backoff.
     *
     * Replaces the fixed 30-second poll: a server that is down for an hour should
     * cost a handful of attempts, not one hundred and twenty.
     */
    private fun scheduleReconnect() {
        if (fatalAuth) return
        val wait = nextDelayMs
        // Grow first so the NEXT failure waits longer, then cap it.
        nextDelayMs = (nextDelayMs * 2).coerceAtMost(MAX_BACKOFF_MS)
        scope.launch {
            delay(wait)
            if (!connected.get() && socket == null && !fatalAuth) connect()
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
        telemetryJob?.cancel()
        telemetryJob = null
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

        /** First reconnect delay; doubles per consecutive failure. */
        private const val BACKOFF_BASE_MS = 2_000L

        /** Ceiling, so a permanently offline server costs one attempt a minute. */
        private const val MAX_BACKOFF_MS = 60_000L

        fun start(context: android.content.Context) {
            context.startService(Intent(context, EdgeUploaderService::class.java))
        }
    }
}
