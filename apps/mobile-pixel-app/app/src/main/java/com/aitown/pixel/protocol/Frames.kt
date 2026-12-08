package com.aitown.pixel.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

/**
 * Wire frames for `WS /ws/town?client=mobile_pixel`.
 *
 * Field names mirror the server's Zod schemas exactly; a mismatch is rejected as
 * INVALID_FRAME server-side, so these are kept in one place.
 */
@Serializable
data class ZoneDto(
    @SerialName("zone_id") val zoneId: String,
    @SerialName("display_name") val displayName: String,
    val category: String,
    @SerialName("adapter_type") val adapterType: String,
    @SerialName("grid_x") val gridX: Int,
    @SerialName("grid_z") val gridZ: Int,
    @SerialName("building_style") val buildingStyle: BuildingStyle? = null,
)

@Serializable
data class BuildingStyle(
    @SerialName("accent_hex") val accentHex: String = "#38bdf8",
    val silhouette: String = "module",
    @SerialName("height_units") val heightUnits: Int = 3,
)

@Serializable
data class AgentDto(
    @SerialName("agent_id") val agentId: String,
    @SerialName("display_name") val displayName: String,
    val role: String,
    @SerialName("current_zone_id") val currentZoneId: String,
    @SerialName("lifecycle_state") val lifecycleState: String,
)

@Serializable
data class WorldSnapshot(
    val zones: List<ZoneDto> = emptyList(),
    val agents: List<AgentDto> = emptyList(),
)

/**
 * One server frame.
 *
 * `payload` is kept as a raw [JsonObject] on purpose: typing it as
 * `WorldSnapshot?` meant every non-snapshot frame (an approval request, an agent
 * state change) failed to decode and was silently dropped. The client dispatches
 * on `type` and decodes the payload into the matching DTO.
 */
@Serializable
data class Envelope(
    val channel: String = "",
    val type: String = "",
    val payload: JsonObject? = null,
)

val TownJson = Json {
    ignoreUnknownKeys = true
    isLenient = true
}
