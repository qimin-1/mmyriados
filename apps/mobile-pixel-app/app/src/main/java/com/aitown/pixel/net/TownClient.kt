package com.aitown.pixel.net

import com.aitown.pixel.BuildConfig
import com.aitown.pixel.protocol.Envelope
import com.aitown.pixel.protocol.TownJson
import com.aitown.pixel.protocol.WorldSnapshot
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit

/**
 * Town websocket client with bounded exponential reconnect.
 *
 * The mobile client subscribes at 500ms (power saving); the UI can request 150ms
 * while its matrix drawer is open.
 */
class TownClient(
    private val baseUrl: String = BuildConfig.TOWN_BASE_URL,
    private val client: OkHttpClient = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .build(),
) {
    sealed interface State {
        data object Connecting : State
        data class Live(val snapshot: WorldSnapshot) : State
        data class Reconnecting(val attempt: Int) : State
    }

    fun stream(token: String, pulseMs: Long = 500): Flow<State> = callbackFlow {
        var attempt = 0
        var socket: WebSocket? = null
        var closed = false

        fun connect() {
            val wsUrl = baseUrl.replaceFirst("https", "wss").replaceFirst("http", "ws")
            val request = Request.Builder()
                .url("$wsUrl/ws/town?client=mobile_pixel&token=$token&pulseMs=$pulseMs")
                .build()

            trySend(if (attempt == 0) State.Connecting else State.Reconnecting(attempt))

            socket = client.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    attempt = 0
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val envelope = runCatching { TownJson.decodeFromString<Envelope>(text) }
                        .getOrNull() ?: return
                    val snapshot = envelope.payload ?: return
                    trySend(State.Live(snapshot))
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (closed) return
                    attempt += 1
                    trySend(State.Reconnecting(attempt))
                    // Exponential backoff capped at 60s: a dead server must not
                    // spin the radio.
                    val delayMs = minOf(60_000L, 1_000L * (1 shl minOf(attempt, 6)))
                    android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
                        { if (!closed) connect() },
                        delayMs,
                    )
                }
            })
        }

        connect()

        awaitClose {
            closed = true
            socket?.close(1000, "screen left")
        }
    }
}
