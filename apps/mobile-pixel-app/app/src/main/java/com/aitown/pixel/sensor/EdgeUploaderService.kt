package com.aitown.pixel.sensor

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.aitown.pixel.MainActivity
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
    /** Credential the current socket was opened with; changes mean a re-pair. */
    private var activeCredential: String? = null

    /**
     * The single telemetry/heartbeat loop.
     *
     * `connect()` used to launch a fresh `while (isActive)` block on every call, and
     * nothing cancelled the previous one — each reconnect leaked another permanent
     * loop. Cancelled before a replacement is started, so there is exactly one.
     */
    private var telemetryJob: Job? = null

    /** Rows per drain page: 50 matches the handoff's measured batch. */
    private val PAGE_SIZE = 50

    /** Consecutive failed attempts; drives the backoff below. */
    private var attempt = 0

    /** `startForeground` runs once; calling it again just churns the notification. */
    private var foregroundStarted = false

    /** Reconnect delay, doubling per failure up to [MAX_BACKOFF_MS]. */
    private var nextDelayMs = BACKOFF_BASE_MS
    private val bootId = java.util.UUID.randomUUID().toString()
    private val frameSeq = java.util.concurrent.atomic.AtomicLong(1L)

    /**
     * Set when the server rejects the credential (4001/4003).
     *
     * Retrying cannot fix a revoked or wrong credential, and retrying fast is what
     * floods the server. The service stops and the console says what to do instead.
     */
    private var fatalAuth = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        /*
         * `startForeground` first, and unconditionally.
         *
         * Android 13–15 refuse a background-started service outright, and Android 14
         * throws on `startForeground` itself when the type is not declared. Posting the
         * notification before anything that can throw means a failure below is a logged
         * reconnect problem, not a crash that takes the queue with it.
         */
        ensureForeground()

        /*
         * A re-pair writes a new server/credential while this service may still be
         * running with the old socket. `onStartCommand` only called connect() when
         * socket == null, so pairing a new server left the uploader attached to the
         * previous town and `fatalAuth` from an old revoked credential blocked any
         * retry. Notice the change, drop the old socket (its callbacks are ignored
         * by the identity guards below), and connect with the new credential.
         */
        val storedCredential = CredentialStore(applicationContext).credential
        if (activeCredential != null && storedCredential != activeCredential) {
            fatalAuth = false
            attempt = 0
            nextDelayMs = BACKOFF_BASE_MS
            telemetryJob?.cancel()
            telemetryJob = null
            val old = socket
            socket = null
            connected.set(false)
            activeCredential = null
            old?.close(1000, "credential changed")
        }

        if (intent?.action == ACTION_DRAIN) {
            /*
             * A drain request after process death has no socket, and `drainOnce`
             * returns immediately in that case — the SMS/notification path starts the
             * service in DRAIN mode only, so nothing ever connected and the queue
             * never uploaded until the Activity was opened.
             */
            if (socket == null) connect()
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

    /**
     * The persistent notification that makes this a legal foreground service.
     *
     * Silent and low priority: it exists because the platform requires one, not because
     * the owner needs to be told the queue is draining. Tapping it opens the town screen,
     * which is where the reason for the service is visible anyway.
     */
    private fun ensureForeground() {
        if (foregroundStarted) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "边缘上传",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "保持与小镇的连接并上传排队的短信与通知"
                setShowBadge(false)
            }
            manager.createNotificationChannel(channel)
        }

        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("AI Town Pixel")
            .setContentText("边缘上传运行中")
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(open)
            .build()

        /*
         * `dataSync` matches the manifest declaration. On API 34 a mismatch throws
         * `MissingForegroundServiceTypeException`; on older versions the two-argument form
         * is what exists, so both branches are real.
         */
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        foregroundStarted = true
    }

    /** One heads-up notification, for a frame the owner should see now. */
    private fun postHeadsUp(title: String, body: String) {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val open = PendingIntent.getActivity(
            this,
            ALERT_NOTIFICATION_ID,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        manager.notify(
            ALERT_NOTIFICATION_ID,
            NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle(title)
                .setContentText(body.take(160))
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(open)
                .build(),
        )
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
        activeCredential = credential

        val wsUrl = serverUrl.replaceFirst("http", "ws") + "/ws/edge"
        val request = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer " + credential)
            .build()

        socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (socket !== webSocket) {
                    webSocket.close(1000, "superseded")
                    return
                }
                /*
                 * The upgrade says nothing about the credential — the server sends
                 * 101 before it validates. The backoff is reset on the first frame
                 * (below) or when the server keeps the socket open, not here.
                 */
                connected.set(true)
                webSocket.send(
                    JSONObject()
                        .put("v", 1)
                        .put("bootId", bootId)
                        .put("seq", frameSeq.getAndIncrement())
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
                if (socket !== webSocket) return
                // A frame from the server is proof the handshake passed validation.
                attempt = 0
                nextDelayMs = BACKOFF_BASE_MS
                val frame = runCatching { JSONObject(text) }.getOrNull() ?: return
                when (frame.optString("type")) {
                    "EDGE_WELCOME", "EDGE_POLICY_CHANGED" -> {
                        scope.launch { drainOnce() }
                    }
                    "EDGE_NACK" -> {
                        val retryable = frame.optBoolean("retryable", true)
                        val eventKey = frame.optString("eventKey")
                        if (!retryable && eventKey.isNotBlank()) {
                            scope.launch { TownDatabaseProvider.get(applicationContext).pendingEvents().ack(eventKey) }
                        }
                    }
                    "EDGE_REVOKED" -> {
                        fatalAuth = true
                        telemetryJob?.cancel()
                        telemetryJob = null
                        webSocket.close(1000, "device revoked")
                    }
                    "ASSIST_REQUEST" -> {
                        val reply = JSONObject()
                            .put("v", 1)
                            .put("type", "ASSIST_RESULT")
                            .put("handoffId", frame.optString("handoffId"))
                            .put("taskId", frame.optString("taskId"))
                            .put("outcome", "ACKED_BY_PIXEL")
                        runCatching { webSocket.send(reply.toString()) }
                    }
                    "EDGE_ACK" -> {
                        val id = frame.optString("idempotencyId")
                        if (id.isNotBlank()) {
                            scope.launch {
                                TownDatabaseProvider.get(applicationContext).pendingEvents().ack(id)
                                drainOnce()
                            }
                        }
                    }
                    /*
                     * An approval is waiting for a person on the phone.
                     *
                     * This frame was ignored, so the server queued a push that no device
                     * ever showed: the approval tab only refreshed if the owner happened to
                     * open it. Posted as a heads-up notification that deep-links to the
                     * town screen, where the approval tab lives.
                     */
                    "EDGE_APPROVAL_PUSH" -> {
                        val reason = frame.optString("reason").ifBlank { "有一项审批在等你" }
                        postHeadsUp("待审批", reason)
                    }
                    /*
                     * The server is asking the device to do something now.
                     *
                     * Answering with the current queue depth is what the server waits for;
                     * dropping the frame left it retrying against a device that was in fact
                     * listening.
                     */
                    "EDGE_CMD_REQ" -> {
                        val requestId = frame.optString("requestId")
                        val command = frame.optString("command")
                        /*
                         * The reply type is `EDGE_CMD_RES`, not `EDGE_CMD_ACK`.
                         *
                         * The server's `EdgeFrameSchema` accepts only `EDGE_CMD_RES` with
                         * `{requestId, ok, output|error}`; an `EDGE_CMD_ACK` failed
                         * `safeParse` and came back as `EDGE_ERROR/INVALID_FRAME`, so
                         * `POST /api/edge/devices/:id/command` could report "sent" and the
                         * console never learned the outcome.
                         */
                        if (requestId.isNotBlank()) {
                            scope.launch {
                                var ok = true
                                var errorText: String? = null
                                var output: String? = null
                                if (command == "drain") {
                                    ok = runCatching { drainOnce() }.onFailure { failure ->
                                        errorText = failure.message ?: failure.javaClass.simpleName
                                    }.isSuccess
                                    output = if (ok) "drained" else null
                                } else {
                                    // A command this build does not implement is a refusal,
                                    // not a silent success.
                                    ok = false
                                    errorText = "unsupported command: " + command
                                }
                                val reply = JSONObject()
                                    .put("type", "EDGE_CMD_RES")
                                    .put("requestId", requestId)
                                    .put("ok", ok)
                                if (output != null) reply.put("output", output)
                                if (errorText != null) reply.put("error", errorText)
                                runCatching { webSocket.send(reply.toString()) }
                            }
                        }
                    }
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (socket !== webSocket) return
                connected.set(false)
                socket = null
                attempt += 1
                scheduleReconnect()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (socket !== webSocket) return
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

    /**
     * Sends the queued rows, page by page; acked rows are deleted by the listener.
     *
     * One page of 50 is not the whole queue: measured in the handoff, a single
     * reconnect with 121 queued events sent 50 and left 71 waiting until some unrelated
     * event or reconnect happened to trigger another drain. The loop below keeps going
     * while pages keep emptying, and stops as soon as a page makes no progress — which
     * is what happens when the socket's buffer is full or the ACKs have not arrived
     * yet. Nothing here waits on the ACK: the send is idempotent and the ACK deletes.
     */
    private suspend fun drainOnce() {
        val ws = socket ?: return
        if (!connected.get()) return
        val dao = TownDatabaseProvider.get(applicationContext).pendingEvents()
        var previousFirstId: String? = null
        while (true) {
            if (!connected.get()) return
            val batch = dao.peek(PAGE_SIZE)
            if (batch.isEmpty()) return
            /*
             * A page whose head did not move means the ACKs for it have not landed:
             * re-sending the same rows adds nothing (the receipt is idempotent, but the
             * socket buffer is finite), so leave the rest for the next tick.
             */
            val firstId = batch.first().idempotencyId
            if (firstId == previousFirstId) return
            previousFirstId = firstId
            for (event in batch) {
                ws.send(toFrame(event))
            }
            if (batch.size < PAGE_SIZE) return
        }
    }

    private fun toFrame(event: PendingEvent): String =
        JSONObject()
            .put("v", 1)
            .put("bootId", bootId)
            .put("seq", frameSeq.getAndIncrement())
            .put("eventKey", event.idempotencyId)
            .put("type", "EDGE_EVENT")
            .put("deviceId", deviceId)
            .put("idempotencyId", event.idempotencyId)
            .put("category", event.category)
            .put("sender", event.sender)
            .put("text", event.text)
            .put("occurredAt", java.time.Instant.ofEpochMilli(event.occurredAt).toString())
            .toString()

    override fun onDestroy() {
        if (foregroundStarted) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            foregroundStarted = false
        }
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
        private const val CHANNEL_ID = "edge_uploader"
        private const val NOTIFICATION_ID = 0xED6E
        private const val ALERT_NOTIFICATION_ID = 0xED6F
        private const val VERSION = "0.2.0"
        private const val TELEMETRY_INTERVAL_MS = 30_000L

        /** First reconnect delay; doubles per consecutive failure. */
        private const val BACKOFF_BASE_MS = 2_000L

        /** Ceiling, so a permanently offline server costs one attempt a minute. */
        private const val MAX_BACKOFF_MS = 60_000L

        /**
         * Starts the uploader legally from anywhere.
         *
         * `startService` from a broadcast receiver is what Android 13–15 rejects; the
         * compat call promotes it to a foreground start, and the service then posts its
         * own notification. The two have to agree, so there is one entry point.
         */
        fun start(context: Context) {
            ContextCompat.startForegroundService(
                context,
                Intent(context, EdgeUploaderService::class.java),
            )
        }

        /** Starts the service and asks it to push the queue now. */
        fun startDrain(context: Context) {
            ContextCompat.startForegroundService(
                context,
                Intent(context, EdgeUploaderService::class.java).setAction(ACTION_DRAIN),
            )
        }
    }
}
