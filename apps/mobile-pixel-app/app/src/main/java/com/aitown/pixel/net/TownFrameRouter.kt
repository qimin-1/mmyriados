package com.aitown.pixel.net

import com.aitown.pixel.protocol.AgentDto
import com.aitown.pixel.protocol.Envelope
import com.aitown.pixel.protocol.TownJson
import com.aitown.pixel.protocol.WorldSnapshot
import com.aitown.pixel.protocol.ZoneDto
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Turns a server frame into the one thing the phone should change.
 *
 * Pure, and separate from [TownClient] for two reasons: the socket needs an Android
 * `Context` to read the paired credential, so a class that also decoded frames could
 * never be unit tested; and the mapping is the part that was silently wrong — it
 * knew four frame types and dropped the rest, so a new zone, an orb, a bridge and
 * the telemetry stream never reached the canvas.
 *
 * Returning `null` means "this frame changes nothing here", which is the right
 * answer for a type this build does not know: a newer server must not crash an
 * older phone.
 */
object TownFrameRouter {
    fun route(envelope: Envelope): TownClient.State? {
        val payload: JsonObject = envelope.payload ?: return null
        return when (envelope.type) {
            "WORLD_SNAPSHOT" -> runCatching {
                TownClient.State.Live(
                    TownJson.decodeFromJsonElement(WorldSnapshot.serializer(), payload),
                )
            }.getOrNull()

            "APPROVAL_REQUIRED" -> TownClient.State.ApprovalRequested(
                taskId = payload.text("taskId"),
                reason = payload.text("reason") ?: payload.text("message") ?: "等待审批",
            )

            /*
             * A person is needed at a screen. The relay tab is the only place that
             * can answer it, so it is a distinct frame rather than another approval:
             * an approval has a decision, this has a live frame and a click.
             */
            "HUMAN_SCREEN_ASSIST" -> TownClient.State.HumanScreenAssist(
                taskId = payload.text("taskId"),
                zoneId = payload.text("zoneId") ?: "",
                reason = payload.text("reason") ?: "需要人工协助",
            )

            "AGENT_STATE_CHANGED" -> {
                val agentId = payload.text("agentId") ?: return null
                TownClient.State.AgentChanged(
                    AgentDto(
                        agentId = agentId,
                        displayName = payload.text("displayName") ?: agentId,
                        role = payload.text("role") ?: "",
                        currentZoneId = payload.text("currentZoneId") ?: "",
                        lifecycleState = payload.text("lifecycleState") ?: "IDLE",
                    ),
                )
            }

            /*
             * A new zone. The server sends the whole row under `zone` because the
             * console reads it that way; decoding it here is what makes a build
             * appear on the phone without a reconnect.
             */
            "ZONE_REGISTERED" -> {
                val zoneId = payload.text("zoneId") ?: return null
                val nested = (payload["zone"] as? JsonObject)?.let { raw ->
                    runCatching { TownJson.decodeFromJsonElement(ZoneDto.serializer(), raw) }
                        .getOrNull()
                }
                TownClient.State.ZoneRegistered(
                    zoneId = zoneId,
                    displayName = nested?.displayName ?: payload.text("displayName") ?: zoneId,
                    zone = nested,
                )
            }

            // Two different zone ids is the whole point: an orb that stays put is
            // an orb that carries no information.
            "ENERGY_ORB_FIRED" -> {
                val from = payload.text("fromZoneId") ?: return null
                val to = payload.text("toZoneId") ?: return null
                TownClient.State.OrbFired(
                    orbType = payload.text("orbType") ?: "TOOL_CALL",
                    fromZoneId = from,
                    toZoneId = to,
                    label = payload.text("label") ?: "",
                )
            }

            "SESSION_CONNECTING", "SESSION_CONNECTED", "SESSION_DISCONNECTED" -> {
                val from = payload.text("fromZoneId") ?: ""
                val to = payload.text("toZoneId") ?: ""
                if (from.isBlank() || to.isBlank()) return null
                TownClient.State.SessionChanged(
                    agentId = payload.text("agentId") ?: "",
                    fromZoneId = from,
                    toZoneId = to,
                    connected = envelope.type == "SESSION_CONNECTED",
                )
            }

            /*
             * The town's own telemetry. Three frame shapes carry it — thinking
             * pulses, matrix lines, circuit traffic — and all of them are one line
             * of text as far as a phone is concerned.
             */
            "THINKING_PULSE_BATCH", "MATRIX_STREAM_BATCH", "CIRCUIT_TRAFFIC" -> {
                val kind = when (envelope.type) {
                    "MATRIX_STREAM_BATCH" -> "MATRIX"
                    "CIRCUIT_TRAFFIC" -> "TRAFFIC"
                    else -> "THINKING"
                }
                val arrayKey = when (kind) {
                    "MATRIX" -> "lines"
                    "TRAFFIC" -> "roads"
                    else -> "items"
                }
                val line = (payload[arrayKey] as? JsonArray)
                    ?.firstOrNull()
                    ?.let { firstJsonText(it) }
                if (line.isNullOrBlank()) null else TownClient.State.CyberPulse(kind, line)
            }

            "ZONE_UPDATED", "ZONE_RETIRED" -> TownClient.State.WorkEvent(
                type = envelope.type,
                resourceRef = payload.text("zoneId") ?: "zone",
                state = envelope.type,
                reason = payload.text("displayName"),
            )

            "CHAT_INTERRUPTED", "APPROVAL_DECIDED", "TOWN_STOPPED",
            "PROGRESS_OVERDUE", "OBSERVER_GAP", "SPEND_AUTH_REQUIRED",
            "RECOVERY_GAP_DETECTED", "REVIEW_OVERDUE" -> TownClient.State.AlertEvent(
                type = envelope.type,
                reason = payload.text("reason") ?: payload.text("title") ?: envelope.type,
            )

            "CONTROL_CHANGED", "SCREEN_CLOSED" -> TownClient.State.WorkEvent(
                type = envelope.type,
                resourceRef = payload.text("handoffId") ?: "screen",
                state = payload.text("outcome") ?: envelope.type,
                reason = payload.text("deviceId"),
            )

            "TASK_CHANGED", "JOB_PROGRESS", "GOAL_REVIEW_DUE", "BUILD_CHANGED",
            "CHANGE_UPDATED", "DEVICE_CHANGED", "BACKUP_PROGRESS", "INTAKE_CHANGED",
            "CAPABILITY_WAIT_CHANGED", "INTENT_CHANGED", "DELIVERY_CHANGED",
            "RESTORE_SCOPE_CHANGED", "DECISION_CHANGED", "READINESS_CHANGED",
            "INPUT_FROZEN", "HANDOVER_CHANGED", "EXPECTED_RUN_CHANGED", "CONFLICT_CHANGED" ->
                TownClient.State.WorkEvent(
                    type = envelope.type,
                    resourceRef = payload.text("resourceRef") ?: payload.text("taskId") ?: envelope.type,
                    state = payload.text("state") ?: "UPDATED",
                    reason = payload.text("reason"),
                )

            else -> null
        }
    }
}

/** One readable field out of an unknown pulse item, for the matrix drawer. */
private fun firstJsonText(element: JsonElement): String? {
    val obj = element as? JsonObject ?: return null
    for (key in listOf("text", "line", "label", "roadKey", "summary", "message")) {
        val value = obj.text(key)
        if (!value.isNullOrBlank()) return value
    }
    return null
}

/** Reads a JSON string field without throwing on a number/bool/null. */
private fun JsonObject.text(key: String): String? {
    val raw: JsonPrimitive = this[key] as? JsonPrimitive ?: return null
    return raw.content.takeIf { it.isNotBlank() && it != "null" }
}
