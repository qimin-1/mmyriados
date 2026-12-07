package com.aitown.pixel.pairing

import com.aitown.pixel.BuildConfig
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.HttpURLConnection
import java.net.URL

/**
 * Pairing against the real API: exchange a short code for a device credential.
 *
 * Uses HttpURLConnection to keep the dependency surface small; the payload and
 * paths match `POST /api/edge/pair`.
 */
object PairingApi {
    private val json = Json { ignoreUnknownKeys = true }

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

    fun pair(code: String, deviceId: String): Result<PairResponse> = runCatching {
        val url = URL("${BuildConfig.TOWN_BASE_URL}/api/edge/pair")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            doOutput = true
            setRequestProperty("Content-Type", "application/json")
            connectTimeout = 15_000
            readTimeout = 20_000
        }
        val body = json.encodeToString(
            PairRequest.serializer(),
            PairRequest(pairingCode = code, deviceId = deviceId),
        )
        conn.outputStream.use { it.write(body.toByteArray()) }

        val stream = if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
        if (conn.responseCode !in 200..299) {
            error("pairing failed: HTTP ${conn.responseCode} $text")
        }
        json.decodeFromString(PairResponse.serializer(), text)
    }
}
