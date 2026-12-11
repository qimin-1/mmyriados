package com.aitown.pixel.net

import com.aitown.pixel.pairing.CredentialStore
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.HttpURLConnection
import java.net.URL

/**
 * Reads an agent's conversation history.
 *
 * The phone could only ever write. A tapped villager showed a send box with no
 * history and no reply, so a directive went out and the owner had no way to see
 * what came back without opening the web console. The route already existed
 * (`GET /api/agents/:id/messages`) — nothing on the phone called it.
 *
 * The page returns oldest-first within `limit`, plus `nextBeforeSeq` for paging
 * backwards. Only the first page is read here: the sheet shows the tail, and the
 * console remains the place to read a long history.
 */
@Serializable
internal data class ChatMessageDto(
    @kotlinx.serialization.SerialName("message_seq") val messageSeq: Long = 0,
    @kotlinx.serialization.SerialName("sender_type") val senderType: String = "",
    @kotlinx.serialization.SerialName("chat_mode") val chatMode: String = "SIDEBAND",
    val content: String = "",
    @kotlinx.serialization.SerialName("created_at") val createdAt: String = "",
)

@Serializable
internal data class ChatHistoryResponse(
    val agentId: String = "",
    val messages: List<ChatMessageDto> = emptyList(),
    val hasMore: Boolean = false,
    val nextBeforeSeq: Long? = null,
)

class ChatHistoryApi(private val store: CredentialStore) {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    internal fun history(agentId: String, limit: Int = 15): List<ChatMessageDto> {
        val base = PairingApiBase.of(store.serverUrl.orEmpty())
        val credential = store.credential ?: error("未配对")
        val safeLimit = limit.coerceIn(1, 100)
        val url = URL("$base/api/agents/$agentId/messages?limit=$safeLimit")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 15_000
            readTimeout = 20_000
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Authorization", "Bearer $credential")
        }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.use { it.readText() }.orEmpty()
        if (code !in 200..299) error("HTTP $code " + text.take(200))
        return json.decodeFromString(ChatHistoryResponse.serializer(), text).messages
    }
}
