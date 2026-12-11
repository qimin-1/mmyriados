package com.aitown.pixel.net

import com.aitown.pixel.pairing.CredentialStore
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.HttpURLConnection
import java.net.URL

/**
 * The screen handoff and the world snapshot, as the phone sees them.
 *
 * Two things were impossible from the phone before: seeing the frame (frames were
 * pushed over a socket and never stored anywhere the phone could ask) and
 * touching it (there was no route that accepted a tap at all). Both now exist as
 * narrow, paired-device-callable endpoints.
 *
 * The tap goes back as `[SCREEN_TAP]` inside a directive, which is what the
 * worker actually reads at its next step boundary — the phone has no control
 * socket into the worker's process, and a directive is durable if the worker is
 * mid-task.
 */
@Serializable
data class LatestFrameDto(
    val mime: String,
    /** Base64 PNG. */
    val data: String,
    val ageMs: Long = 0,
)

@Serializable
private data class LatestFrameEnvelope(
    val frame: LatestFrameDto? = null,
)

private class Http(private val store: CredentialStore) {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    fun call(path: String, method: String, body: String? = null): String {
        val base = PairingApiBase.of(store.serverUrl.orEmpty())
        val credential = store.credential ?: error("未配对")
        val conn = (URL(base + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 15_000
            readTimeout = 20_000
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Authorization", "Bearer $credential")
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
        }
        if (body != null) {
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.use { it.readText() }.orEmpty()
        if (code !in 200..299) {
            error("HTTP $code " + text.take(200))
        }
        return text
    }

    fun decodeLatest(text: String): LatestFrameDto? =
        json.decodeFromString(LatestFrameEnvelope.serializer(), text).frame
}

class HandoffApi(private val store: CredentialStore) {
    private val http = Http(store)

    /** The most recent frame for a zone, or null when there is none recent. */
    fun latestFrame(zoneId: String): LatestFrameDto? =
        http.decodeLatest(http.call("/api/screen/$zoneId/latest", "GET"))

    /**
     * Sends one tap, as a percentage of the image.
     *
     * Percentages rather than pixels: the phone's viewport and the desktop's
     * resolution differ, and the pair is resolved by the side that knows its own
     * screen size. Delegates to [DirectiveApi] so the message body has exactly one
     * definition — two serializers for one body is how a field silently stops
     * being sent.
     */
    fun sendTap(zoneId: String, xPercent: Float, yPercent: Float, taskId: String? = null): String {
        /*
         * The formal tap route.
         *
         * This posted `[SCREEN_TAP] …` to `sentinel` through the chat API. The sentinel
         * has no desktop control and no parked task, so the tap was a message nobody acted
         * on; the worker waiting in SUSPENDED_HUMAN_ASSIST never saw it. The route records
         * the coordinates on that task and dispatches its executor.
         */
        val body = buildString {
            append("{\"x\":")
            append(xPercent.coerceIn(0f, 100f))
            append(",\"y\":")
            append(yPercent.coerceIn(0f, 100f))
            if (taskId != null) {
                append(",\"taskId\":\"")
                append(taskId)
                append('"')
            }
            append('}')
        }
        return http.call("/api/screen/$zoneId/tap", "POST", body)
    }

    /** Marks the human verification finished and requeues the parked task. */
    fun completeHandoff(taskId: String? = null): String {
        if (taskId == null) {
            // Without a task id there is nothing to requeue; the approval queue
            // decides per task, so say so rather than posting to a fake id.
            error("没有待交还的任务：请先在审批页处理 HUMAN_SCREEN_ASSIST 条目")
        }
        return http.call("/api/tasks/$taskId/screen-handoff-done", "POST")
    }
}

/** The zones/agents the pixel screen paints, for installs that cannot open a socket. */
@Serializable
data class WorldSnapshotDto(
    val zones: List<com.aitown.pixel.protocol.ZoneDto> = emptyList(),
    val agents: List<com.aitown.pixel.protocol.AgentDto> = emptyList(),
)

class WorldApi(private val store: CredentialStore) {
    private val http = Http(store)
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    fun snapshot(): WorldSnapshotDto {
        // Reuses the socket DTOs: the server emits the same field names on both
        // transports, so one set of serializers serves both.
        val text = http.call("/api/world/snapshot", "GET")
        return json.decodeFromString(WorldSnapshotDto.serializer(), text)
    }
}
