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
import kotlinx.serialization.json.JsonPrimitive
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
    }

    fun stream(token: String, pulseMs: Long = 500): Flow<State> = callbackFlow {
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

        fun connect() {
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

    /** Maps one envelope to a state, or null when the frame is not for the UI. */
    private fun dispatch(envelope: Envelope): State? {
        val payload: JsonObject = envelope.payload ?: return null
        return when (envelope.type) {
            "WORLD_SNAPSHOT" -> runCatching {
                State.Live(TownJson.decodeFromJsonElement(WorldSnapshot.serializer(), payload))
            }.getOrNull()

            "APPROVAL_REQUIRED" -> State.ApprovalRequested(
                taskId = payload.text("taskId"),
                reason = payload.text("reason") ?: payload.text("message") ?: "等待审批",
            )

            "AGENT_STATE_CHANGED" -> {
                val agentId = payload.text("agentId") ?: return null
                State.AgentChanged(
                    AgentDto(
                        agentId = agentId,
                        displayName = payload.text("displayName") ?: agentId,
                        role = payload.text("role") ?: "",
                        currentZoneId = payload.text("currentZoneId") ?: "",
                        lifecycleState = payload.text("lifecycleState") ?: "IDLE",
                    ),
                )
            }

            else -> null
        }
    }
}

/** Reads a JSON string field without throwing on a number/bool/null. */
private fun JsonObject.text(key: String): String? {
    val raw: JsonPrimitive? = this[key] as? JsonPrimitive
    val value = raw?.content
    return value?.takeIf { it.isNotBlank() && it != "null" }
}

/** Convenience for the UI: zone lookup by id from a decoded snapshot. */
fun WorldSnapshot.zoneOf(zoneId: String): ZoneDto? = zones.firstOrNull { it.zoneId == zoneId }