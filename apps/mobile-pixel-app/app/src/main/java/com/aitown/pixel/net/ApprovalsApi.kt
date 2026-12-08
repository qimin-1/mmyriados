package com.aitown.pixel.net

import com.aitown.pixel.pairing.CredentialStore
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.HttpURLConnection
import java.net.URL

/**
 * Pending approvals, and the decision, over the same REST endpoints the web
 * console uses.
 *
 * The app's approval tab used to list zones and call itself "approvals". A phone
 * is the one device the owner actually carries, so approving a blocked worker —
 * a captcha, a payment, an external delete — has to work from here, with the
 * real decision reaching `POST /api/approvals/:id/decide`.
 *
 * The credential is sent as a bearer header, not in a query string: URLs are
 * logged by every proxy on the way.
 */
@Serializable
data class ApprovalDto(
    @SerialName("approval_id") val approvalId: String,
    @SerialName("task_id") val taskId: String? = null,
    @SerialName("zone_id") val zoneId: String? = null,
    @SerialName("risk_category") val riskCategory: String = "",
    @SerialName("action_summary") val actionSummary: String = "",
    val status: String = "",
    @SerialName("created_at") val createdAt: String? = null,
)

@Serializable
private data class ApprovalList(
    val approvals: List<ApprovalDto> = emptyList(),
)

@Serializable
private data class DecideBody(
    val decision: String,
    val note: String? = null,
)

class ApprovalsApi(private val store: CredentialStore) {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    private fun open(path: String, method: String): HttpURLConnection {
        val base = PairingApiBase.of(store.serverUrl.orEmpty())
        val credential = store.credential ?: error("未配对")
        return (URL(base + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 15_000
            readTimeout = 15_000
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Authorization", "Bearer $credential")
            if (method != "GET") {
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
        }
    }

    suspend fun pending(): List<ApprovalDto> {
        val conn = open("/api/approvals?status=PENDING", "GET")
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.use { it.readText() }.orEmpty()
        if (code !in 200..299) {
            error("读取审批失败：HTTP $code " + text.take(160))
        }
        return json.decodeFromString(ApprovalList.serializer(), text).approvals
    }

    suspend fun decide(approvalId: String, approved: Boolean, note: String? = null) {
        val conn = open("/api/approvals/$approvalId/decide", "POST")
        val body = json.encodeToString(
            DecideBody.serializer(),
            DecideBody(decision = if (approved) "APPROVED" else "REJECTED", note = note),
        )
        conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        val code = conn.responseCode
        if (code !in 200..299) {
            val text = conn.errorStream?.bufferedReader()?.use { it.readText() }.orEmpty()
            error("审批提交失败：HTTP $code " + text.take(160))
        }
    }
}

/** Base URL normalisation, shared with pairing so both agree on the host. */
object PairingApiBase {
    fun of(raw: String): String = com.aitown.pixel.pairing.PairingApi.normalizeBase(raw)
}