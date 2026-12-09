package com.aitown.pixel.net

import com.aitown.pixel.pairing.CredentialStore
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.HttpURLConnection
import java.net.URL

/**
 * The data report, over the same endpoint the console reads.
 *
 * Kept separate from `LocalReport`-style computeds: the phone shows the town's
 * numbers, not its own, and computing them locally would be a second
 * implementation of the same query — the kind that drifts.
 */
@Serializable
private data class HourBucket(
    val hour: String = "",
    val tokens: Long = 0,
)

@Serializable
private data class OverviewDto(
    @SerialName("totalTokensToday") val totalTokensToday: Long = 0,
    @SerialName("totalTasks") val totalTasks: Int = 0,
    /** Null when no task has settled yet; a rate over zero tasks is not a fact. */
    @SerialName("successRate") val successRate: Double? = null,
    @SerialName("hourlySeries") val hourlySeries: List<HourBucket> = emptyList(),
)

class TelemetryApi(private val store: CredentialStore) {
    data class Report(
        val totalTokensToday: Long,
        val totalTasks: Int,
        val successRate: Double?,
        val hourlySeries: List<Pair<String, Long>>,
    )

    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    fun overview(): Report {
        val base = PairingApiBase.of(store.serverUrl.orEmpty())
        val credential = store.credential ?: error("未配对")
        val conn = (URL("$base/api/telemetry/overview").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 15_000
            readTimeout = 15_000
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Authorization", "Bearer $credential")
        }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.use { it.readText() }.orEmpty()
        if (code !in 200..299) error("HTTP $code " + text.take(160))
        val dto = json.decodeFromString(OverviewDto.serializer(), text)
        return Report(
            totalTokensToday = dto.totalTokensToday,
            totalTasks = dto.totalTasks,
            successRate = dto.successRate,
            hourlySeries = dto.hourlySeries.map { it.hour to it.tokens },
        )
    }
}
