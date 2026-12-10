package com.aitown.pixel.net

import com.aitown.pixel.pairing.CredentialStore
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.HttpURLConnection
import java.net.URL

/**
 * Sends a directive to one agent, from the phone.
 *
 * This is the only write channel a paired phone has into a worker's loop. A tap
 * on the canvas becomes a message rather than a control command because the
 * phone has no socket into the worker's process: a directive is durable, and the
 * worker reads it at its next step boundary even while it is mid-task.
 *
 * The endpoint is the same one the console uses, so the message shows up in the
 * agent's history with the right sender rather than in a side channel nobody
 * looks at.
 *
 * The field is `mode`, not `chatMode`. The server validates the body with
 * `PostAgentMessageSchema`, which reads `mode` and defaults it to `SIDEBAND` when
 * absent — so the previous spelling parsed cleanly and every directive the phone
 * ever sent was silently handled as a read-only side conversation. The owner saw
 * "已发送" and the worker never received a directive at all.
 */
@Serializable
internal data class DirectiveBody(
    val content: String,
    val mode: String,
)

/** The two channels the message route accepts. */
enum class ChatMode {
    /** Read-only conversation; never touches the running task's context. */
    SIDEBAND,

    /** Owner instruction; the worker reads it at its next step boundary. */
    DIRECTIVE,
}

class DirectiveApi(private val store: CredentialStore) {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    fun send(
        agentId: String,
        content: String,
        mode: ChatMode = ChatMode.DIRECTIVE,
    ): String {
        val base = PairingApiBase.of(store.serverUrl.orEmpty())
        val credential = store.credential ?: error("未配对")
        val url = URL("$base/api/agents/$agentId/messages")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 15_000
            // A directive can queue behind the worker's current hop, so the reply
            // may legitimately take a while; the timeout is generous on purpose.
            readTimeout = 45_000
            doOutput = true
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("Authorization", "Bearer $credential")
        }
        val body = json.encodeToString(DirectiveBody.serializer(), DirectiveBody(content, mode.name))
        conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.use { it.readText() }.orEmpty()
        if (code !in 200..299) error("HTTP $code " + text.take(200))
        return text
    }
}
