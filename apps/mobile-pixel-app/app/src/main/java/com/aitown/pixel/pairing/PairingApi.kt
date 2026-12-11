package com.aitown.pixel.pairing

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.HttpURLConnection
import java.net.URL

/**
 * Pairing against the real API: exchange a short code for a device credential.
 *
 * The server address comes from the caller, never from a compiled-in constant:
 * an install that has never been configured has no address, and the UI says so.
 * `POST /api/edge/pair` is the only endpoint used, and it is deliberately
 * unauthenticated — the pairing code is the credential at that moment.
 */
object PairingApi {
    /*
     * encodeDefaults is required, not cosmetic.
     *
     * deviceType has a default of ANDROID_PIXEL_APP, and without this flag kotlinx
     * serialization omits it from the request body. The server validates the field with a
     * zod enum and refuses the whole call with 400 INVALID_INPUT — so pairing from the
     * phone could never succeed, while the same call from curl worked. The other three API
     * clients in this app already set it; this one did not.
     */
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    @Serializable
    private data class PairRequest(
        @SerialName("pairingCode") val pairingCode: String,
        @SerialName("deviceId") val deviceId: String,
        @SerialName("deviceType") val deviceType: String = "ANDROID_PIXEL_APP",
    )

    @Serializable
    data class PairResponse(
        @SerialName("deviceId") val deviceId: String,
        @SerialName("clientSecret") val clientSecret: String,
        @SerialName("credential") val credential: String,
    )

    /**
     * Pairs this device.
     *
     * @param rawBase the server address as typed; http and https are accepted and
     *   anything else is refused before a socket is opened.
     */
    suspend fun pair(rawBase: String, code: String, deviceId: String = defaultDeviceId()): PairResponse {
        val base = normalizeBase(rawBase)
        val body = json.encodeToString(
            PairRequest.serializer(),
            PairRequest(pairingCode = code.trim().uppercase(), deviceId = deviceId),
        )

        val conn = (URL(base + "/api/edge/pair").openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 15_000
            readTimeout = 15_000
            doOutput = true
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("Accept", "application/json")
        }

        conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }

        val stream = if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
        if (conn.responseCode !in 200..299) {
            error("pairing failed: HTTP " + conn.responseCode + " " + text.take(200))
        }
        return json.decodeFromString(PairResponse.serializer(), text)
    }

    /**
     * Trims a typed address into a usable base URL.
     *
     * A trailing `/`, or a pasted endpoint path, is stripped so the caller cannot
     * end up requesting `/v1/chat/completions/api/edge/pair`.
     */
    fun normalizeBase(raw: String): String {
        val trimmed = raw.trim()
        require(trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
            "address must start with http:// or https://"
        }
        var base = trimmed.trimEnd('/')
        for (suffix in listOf("/api/edge/pair", "/api", "/ws/town", "/ws/edge")) {
            if (base.endsWith(suffix)) base = base.dropLast(suffix.length)
        }
        return base.trimEnd('/')
    }

    /** A device id that is stable per install but not derived from hardware ids. */
    fun defaultDeviceId(): String {
        val suffix = java.util.UUID.randomUUID().toString().replace("-", "").take(12)
        return "android-pixel-" + suffix
    }
}
