package com.aitown.pixel.net

import android.content.Context
import com.aitown.pixel.pairing.CredentialStore
import com.aitown.pixel.protocol.AgentDto
import com.aitown.pixel.protocol.Envelope
import com.aitown.pixel.protocol.TownJson
import com.aitown.pixel.protocol.WorldSnapshot
import com.aitown.pixel.protocol.ZoneDto
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit

/**
 * Town websocket client with bounded exponential reconnect.
 *
 * The address and the credential both come from [CredentialStore], filled in by
 * pairing. Nothing is compiled in, so an unpaired install simply has no target
 * and the UI says "未配对" instead of dialling a placeholder domain.
 *
 * Two details that used to be wrong:
 *  * the credential rode in the URL (`?token=...`), which every proxy logs — it
 *    now travels as an `Authorization: Bearer` header, which OkHttp supports on
 *    a websocket handshake;
 *  * every frame was decoded as a `WorldSnapshot`, so a snapshot-less frame
 *    (approval request, agent state change) decoded to `null` and was dropped.
 *    Frames are now dispatched on `type`.
 *
 * The mobile client subscribes at 500ms (power saving); the UI can request 150ms
 * while its matrix drawer is open.
 */
class TownClient(
    private val baseUrl: String,
    private val client: OkHttpClient = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .build(),
) {
    constructor(context: Context) : this(
        baseUrl = CredentialStore(context.applicationContext).serverUrl.orEmpty(),
    )

    sealed interface State {
        data object Connecting : State
        data class Live(val snapshot: WorldSnapshot) : State
        data class Reconnecting(val attempt: Int) : State

        /** A worker is blocked on a person; the approval tab should refresh. */
        data class ApprovalRequested(val taskId: String?, val reason: String) : State

        /** One agent moved; carries just enough to patch the local list. */
        data class AgentChanged(val agent: AgentDto) : State

        /**
         * A zone was built. The payload carries the whole `zones` row under `zone`,
         * which is what the 3D scene reads; the flat fields are a readable fallback
         * for a client that only wants the id and the name.
         */
        data class ZoneRegistered(
            val zoneId: String,
            val displayName: String,
            val zone: ZoneDto?,
        ) : State

        /** Something moved between two zones. The canvas draws the arc. */
        data class OrbFired(
            val orbType: String,
            val fromZoneId: String,
            val toZoneId: String,
            val label: String,
        ) : State

        /**
         * A light bridge opened or closed between two zones. `connecting` is the
         * difference between the two frames, so the canvas can draw a dim arc that
         * brightens rather than two separate paths.
         */
        data class SessionChanged(
            val agentId: String,
            val fromZoneId: String,
            val toZoneId: String,
            val connected: Boolean,
        ) : State

        /** A person is needed at a screen; the relay tab should refresh. */
        data class HumanScreenAssist(val taskId: String?, val zoneId: String, val reason: String) : State

        /** One line of the town's own telemetry, for the matrix drawer. */
        data class CyberPulse(val kind: String, val text: String) : State

        /** V7.2 town.work.stream event projection. */
        data class WorkEvent(val type: String, val resourceRef: String, val state: String, val reason: String?) : State

        /** V7.2 town.alert.stream lifecycle notification. */
        data class AlertEvent(val type: String, val reason: String) : State
    }

    /**
     * The two pulse rates the console offers (spec §13.2).
     *
     * The websocket URL carries it, so switching means reconnecting: the server
     * flushes a mobile client on a fixed 500ms timer and has no frame to change it.
     */
    enum class PulseRate(val millis: Long) {
        /** Idle / power saving. */
        MOBILE(500),

        /** The matrix drawer is open; the town's own 150ms cadence. */
        DRAWER(150),
    }

    fun stream(token: String, rate: PulseRate): Flow<State> = stream(token, rate.millis)

    fun stream(token: String, pulseMs: Long): Flow<State> = callbackFlow {
        if (baseUrl.isBlank()) {
            // No address means pairing never completed. Emitting Reconnecting
            // would imply a retry that can never succeed.
            trySend(State.Reconnecting(0))
            close()
            return@callbackFlow
        }

        var attempt = 0
        var socket: WebSocket? = null
        var closed = false
        var pendingReconnect: Runnable? = null

        // Assigned just below: a local function cannot refer to a sibling declared later,
        // and the reconnect callback needs to call startSocket.
        var startSocket: () -> Unit = {}

        /**
         * Schedules the next attempt, or does nothing when the flow has been closed.
         *
         * Shared by `onFailure` and `onClosed` so the two cannot drift apart: a clean close
         * and a network failure both mean "not connected", and the old code treated only
         * the second one that way.
         *
         * The reconnect is stored on the flow's own `pendingReconnect` so `awaitClose` can
         * cancel it; a handler callback that outlived the flow would open a socket for a
         * screen nobody is looking at.
         */
        fun scheduleReconnect(reason: String) {
            if (closed) return
            attempt += 1
            trySend(State.Reconnecting(attempt))
            // Exponential backoff capped at 60s: a dead server must not spin the radio.
            val delayMs = minOf(60_000L, 1_000L * (1 shl minOf(attempt, 6)))
            val task = Runnable {
                pendingReconnect = null
                if (!closed) {
                    android.util.Log.i("TownClient", "reconnecting after $reason, attempt $attempt")
                    startSocket()
                }
            }
            pendingReconnect = task
            android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(task, delayMs)
        }

        startSocket = fun() {
            val wsUrl = baseUrl.replaceFirst("https", "wss").replaceFirst("http", "ws")
            val request = Request.Builder()
                .url("$wsUrl/ws/town?client=mobile_pixel&pulseMs=$pulseMs")
                .header("Authorization", "Bearer $token")
                .build()

            trySend(if (attempt == 0) State.Connecting else State.Reconnecting(attempt))

            socket = client.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    attempt = 0
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val envelope = runCatching { TownJson.decodeFromString<Envelope>(text) }
                        .getOrNull() ?: return
                    dispatch(envelope)?.let { trySend(it) }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    scheduleReconnect("failure: ${t.message ?: t.javaClass.simpleName}")
                }

                /**
                 * A clean close from the server.
                 *
                 * This was missing. `onFailure` handled a network error, but a server
                 * restart or a gateway closing the socket normally arrives here — so the
                 * phone kept a dead socket and showed the last frame indefinitely. Same
                 * path as a failure, including the backoff and the attempt counter.
                 */
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    scheduleReconnect("closed code=$code reason=$reason")
                }
            })
        }

        startSocket()

        awaitClose {
            closed = true
            // Cancel a pending attempt: leaving the screen must not open a socket for a
            // page nobody is looking at, and the handler would have outlived the flow.
            pendingReconnect?.let {
                android.os.Handler(android.os.Looper.getMainLooper()).removeCallbacks(it)
                pendingReconnect = null
            }
            socket?.close(1000, "screen left")
        }
    }

    /**
     * Maps one envelope to a state, or null when the frame is not for the UI.
     *
     * The mapping itself lives in [TownFrameRouter] so it can be exercised without
     * an Android `Context`; this method is the socket's one-line call into it.
     */
    private fun dispatch(envelope: Envelope): State? = TownFrameRouter.route(envelope)
}

/** Convenience for the UI: zone lookup by id from a decoded snapshot. */
fun WorldSnapshot.zoneOf(zoneId: String): ZoneDto? = zones.firstOrNull { it.zoneId == zoneId }