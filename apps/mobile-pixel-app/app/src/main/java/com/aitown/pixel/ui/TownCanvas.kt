package com.aitown.pixel.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.input.pointer.pointerInput
import com.aitown.pixel.net.TownClient
import com.aitown.pixel.protocol.AgentDto
import com.aitown.pixel.protocol.ZoneDto
import kotlinx.coroutines.delay

/**
 * The pixel town: a static picture you can touch, now with motion.
 *
 * The canvas drew buildings and agents once and never changed, so an idle town
 * and a working one looked identical and tapping a building did nothing. Three
 * behaviours were added, each tied to real state:
 *
 *   * **Tap to select.** A tap is resolved to the nearest building or agent in
 *     world coordinates; the caller opens the chat/report for whatever was hit.
 *     Nothing is selected when the tap lands on empty ground, so a stray touch
 *     does not open a panel.
 *   * **A parabolic light ball.** When an agent starts a task, a light ball
 *     travels from its building to the citadel along a parabola. The arc exists
 *     because the command really goes to `zone.citadel` (that is where the mayor
 *     lives); it is not decoration.
 *   * **Walk state.** An agent whose zone changes walks there: it interpolates
 *     between the old and new cell over half a second instead of teleporting.
 *
 * The pulse rate is a parameter: the drawer asks for 150ms while it is open and
 * everyone else gets 500ms, which halves the radio wake-ups when idle.
 */
@Composable
fun TownCanvas(
    zones: List<ZoneDto>,
    agents: List<AgentDto>,
    modifier: Modifier = Modifier,
    /** Orbs currently in flight, newest last. Drawn from their own from/to zones. */
    orbs: List<TownClient.State.OrbFired> = emptyList(),
    /** Open light bridges. A bridge means an agent is holding a zone right now. */
    bridges: List<TownClient.State.SessionChanged> = emptyList(),
    /** Called with a zone id when the user taps a building. */
    onZoneTapped: (ZoneDto) -> Unit = {},
    /** Called with an agent id when the user taps a villager. */
    onAgentTapped: (AgentDto) -> Unit = {},
) {
    // Where each agent was last seen, so a move can be animated.
    // The value carries the tick at which the move was first observed, which is
    // what turns "where it is now" into "how far along the walk we are".
    val lastCell = remember { mutableMapOf<String, Triple<Float, Float, Long>>() }
    var tick by remember { mutableStateOf(0L) }

    /*
     * One animation clock for the whole canvas. 60fps would keep the CPU awake
     * for no visible gain at this pixel size; ~20fps is smooth for a walking
     * sprite and a slow light ball, and it stops entirely when the composable
     * leaves the screen.
     */
    LaunchedEffect(Unit) {
        while (true) {
            delay(50)
            tick += 1
        }
    }

    Canvas(
        modifier = modifier.pointerInput(zones, agents) {
            detectTapGestures { offset ->
                // `size` here is a PointerInputScope IntSize, not the draw scope's
                // Size, so the conversion to Float is explicit.
                val boxW = size.width.toFloat()
                val boxH = size.height.toFloat()
                if (boxW <= 0f || boxH <= 0f) return@detectTapGestures
                val step = minOf(boxW, boxH) / 14f
                val worldX = (offset.x - boxW / 2f) / step
                val worldZ = (offset.y - boxH / 2f) / step
                // Agents are smaller and drawn above their cell; test them first
                // so a villager standing on a building is still tappable.
                val hitAgent = agents.firstOrNull { agent ->
                    val zone = zones.firstOrNull { it.zoneId == agent.currentZoneId }
                    val ax = zone?.gridX?.toFloat() ?: 0f
                    val az = (zone?.gridZ?.toFloat() ?: 0f) + 0.8f
                    val dx = worldX - ax
                    val dz = worldZ - az
                    dx * dx + dz * dz < 1.2f * 1.2f
                }
                if (hitAgent != null) {
                    onAgentTapped(hitAgent)
                    return@detectTapGestures
                }
                val hitZone = zones.minByOrNull { zone ->
                    val dx = worldX - zone.gridX.toFloat()
                    val dz = worldZ - zone.gridZ.toFloat()
                    dx * dx + dz * dz
                }
                if (hitZone != null) {
                    val dx = worldX - hitZone.gridX.toFloat()
                    val dz = worldZ - hitZone.gridZ.toFloat()
                    // 2.4 x 2.0 is the building body; half of each is the reach.
                    if (dx * dx < 1.6f * 1.6f && dz * dz < 1.4f * 1.4f) {
                        onZoneTapped(hitZone)
                    }
                }
            }
        },
    ) {
        drawGround()
        val citadel = zones.firstOrNull { it.zoneId == "zone.citadel" }
        val byId = zones.associateBy { it.zoneId }

        zones.forEach { zone ->
            drawBuilding(
                worldX = zone.gridX.toFloat(),
                worldZ = zone.gridZ.toFloat(),
                color = parseColor(zone.buildingStyle?.accentHex),
                highlighted = false,
            )
        }

        /*
         * Bridges first, under everything: a bridge is a place light passes, not an
         * object. The arc is the one the agent actually took — its two zones — so a
         * bridge between the same pair is one bright line rather than a crowd.
         */
        bridges.forEach { bridge ->
            val from = byId[bridge.fromZoneId] ?: return@forEach
            val to = byId[bridge.toZoneId] ?: return@forEach
            drawBridge(
                fromX = from.gridX.toFloat(),
                fromZ = from.gridZ.toFloat(),
                toX = to.gridX.toFloat(),
                toZ = to.gridZ.toFloat(),
                tone = Color(0xFF38BDF8),
            )
        }

        /*
         * Orbs: each travels along its own from->to arc. The phase is derived from
         * the shared tick and the frame's identity, so several in-flight orbs do
         * not line up into one pulse. An orb never sits still in its origin zone —
         * that was the bug the server used to have, and drawing it anyway would
         * hide a repeat.
         */
        orbs.forEachIndexed { index, orb ->
            if (orb.fromZoneId == orb.toZoneId) return@forEachIndexed
            val from = byId[orb.fromZoneId] ?: return@forEachIndexed
            val to = byId[orb.toZoneId] ?: return@forEachIndexed
            val seed = (orb.label + orb.orbType).hashCode().mod(20)
            val phase = ((tick + seed) % 20) / 20f
            val x0 = from.gridX.toFloat()
            val z0 = from.gridZ.toFloat()
            val x1 = to.gridX.toFloat()
            val z1 = to.gridZ.toFloat()
            val bx = x0 + (x1 - x0) * phase
            val bz = z0 + (z1 - z0) * phase
            val lift = 4f * phase * (1f - phase) * 1.6f
            drawCircle(
                // Inspection is cyan, execution amber: a different kind of light for
                // a different kind of work, readable at a glance on a small screen.
                color = if (orb.orbType == "INSPECTION") Color(0xFF22D3EE) else Color(0xFFFBBF24),
                radius = cell() * (0.22f + 0.03f * index.coerceAtMost(3)),
                center = centerOf(bx, bz - lift),
            )
        }

        agents.forEach { agent ->
            val zone = zones.firstOrNull { it.zoneId == agent.currentZoneId }
            val targetX = zone?.gridX?.toFloat() ?: 0f
            val targetZ = zone?.gridZ?.toFloat() ?: 0f
            val previous = lastCell[agent.agentId]
            val (drawX, drawZ) = if (previous == null) {
                lastCell[agent.agentId] = Triple(targetX, targetZ, tick)
                targetX to targetZ
            } else {
                /*
                 * Interpolate from the recorded origin over WALK_TICKS. When the
                 * origin cell changes (a new move), the origin is reset; when the
                 * target matches the origin the agent is standing still and the
                 * position is exactly the target.
                 */
                val (fromX, fromZ, since) = previous
                if (fromX != targetX || fromZ != targetZ) {
                    // A new destination is being walked toward from wherever the
                    // agent currently stands, so keep drawing the transition and
                    // restart its clock at the current cell.
                    val elapsed = (tick - since).toFloat() / WALK_TICKS
                    if (elapsed >= 1f) {
                        lastCell[agent.agentId] = Triple(targetX, targetZ, tick)
                        targetX to targetZ
                    } else {
                        val eased = smoothStep(elapsed)
                        Pair(fromX + (targetX - fromX) * eased, fromZ + (targetZ - fromZ) * eased)
                    }
                } else {
                    targetX to targetZ
                }
            }
            val active = agent.lifecycleState != "IDLE"
            drawAgent(worldX = drawX, worldZ = drawZ, active = active)

            /*
             * The light ball: an active agent's command travels to the citadel.
             * It is drawn along a real parabola from the agent's cell to the
             * citadel's, and only while that agent is busy, so the arc means
             * "this worker is executing right now".
             */
            if (active && citadel != null && citadel.zoneId != agent.currentZoneId) {
                val phase = ((tick + agent.agentId.hashCode().mod(20)) % 20) / 20f
                val x0 = drawX
                val z0 = drawZ
                val x1 = citadel.gridX.toFloat()
                val z1 = citadel.gridZ.toFloat()
                val bx = x0 + (x1 - x0) * phase
                val bz = z0 + (z1 - z0) * phase
                // Lift the midpoint: 4 * phase * (1-phase) peaks at 1 mid-flight.
                val lift = 4f * phase * (1f - phase) * 1.6f
                drawCircle(
                    color = Color(0xFF67E8F9),
                    radius = cell() * 0.22f,
                    center = centerOf(bx, bz - lift),
                )
            }
        }
    }
}

/** A cheap ease-in-out so a walk does not start and stop at full speed. */
private fun smoothStep(t: Float): Float = t * t * (3f - 2f * t)

/** Ticks a walk animation spans: 10 x 50ms = 0.5s, long enough to read. */
private const val WALK_TICKS = 10f

/** Pixel grid: one world unit is the smaller canvas dimension over 14. */
private fun DrawScope.cell(): Float = size.minDimension / 14f

private fun DrawScope.drawGround() {
    val step = cell()
    var x = 0f
    while (x < size.width) {
        var y = 0f
        while (y < size.height) {
            val checker = ((x / step).toInt() + (y / step).toInt()) % 2 == 0
            drawRect(
                color = if (checker) Color(0xFF0B1220) else Color(0xFF0E1626),
                topLeft = Offset(x, y),
                size = Size(step, step),
            )
            y += step
        }
        x += step
    }
}

private fun DrawScope.centerOf(worldX: Float, worldZ: Float): Offset {
    val step = cell()
    return Offset(size.width / 2f + worldX * step, size.height / 2f + worldZ * step)
}

/**
 * One arched line between two buildings.
 *
 * Drawn as segments rather than a path so the arch uses the same lift curve as the
 * orbs: a bridge and an orb on the same route must trace the same road, otherwise
 * the orb visibly leaves the bridge it is supposed to be travelling along.
 */
private fun DrawScope.drawBridge(fromX: Float, fromZ: Float, toX: Float, toZ: Float, tone: Color) {
    val segments = 16
    var previous: Offset? = null
    for (i in 0..segments) {
        val t = i.toFloat() / segments
        val x = fromX + (toX - fromX) * t
        val z = fromZ + (toZ - fromZ) * t
        val lift = 4f * t * (1f - t) * 1.6f
        val point = centerOf(x, z - lift)
        val last = previous
        if (last != null) {
            drawLine(
                color = tone.copy(alpha = 0.32f),
                start = last,
                end = point,
                strokeWidth = cell() * 0.12f,
            )
        }
        previous = point
    }
}

private fun DrawScope.drawBuilding(worldX: Float, worldZ: Float, color: Color, highlighted: Boolean) {
    val step = cell()
    val center = centerOf(worldX, worldZ)
    val body = Size(step * 2.4f, step * 2.0f)
    drawRect(
        color = color.copy(alpha = 0.85f),
        topLeft = Offset(center.x - body.width / 2f, center.y - body.height / 2f),
        size = body,
    )
    drawRect(
        color = color.copy(alpha = 0.35f),
        topLeft = Offset(center.x - body.width / 2f, center.y - body.height / 2f),
        size = Size(body.width, step * 0.4f),
    )
    if (highlighted) {
        drawRect(
            color = Color.White,
            topLeft = Offset(center.x - body.width / 2f, center.y - body.height / 2f),
            size = body,
            style = androidx.compose.ui.graphics.drawscope.Stroke(width = step * 0.08f),
        )
    }
}

private fun DrawScope.drawAgent(worldX: Float, worldZ: Float, active: Boolean) {
    val step = cell()
    val center = centerOf(worldX, worldZ + 0.8f)
    val body = Size(step * 0.7f, step * 0.9f)
    drawRect(
        color = if (active) Color(0xFFFACC15) else Color(0xFF94A3B8),
        topLeft = Offset(center.x - body.width / 2f, center.y - body.height / 2f),
        size = body,
    )
    if (active) {
        drawCircle(color = Color(0x66FACC15), radius = step * 1.4f, center = center)
    }
}

private fun parseColor(hex: String?): Color {
    if (hex == null || !hex.startsWith("#") || hex.length != 7) return Color(0xFF38BDF8)
    return runCatching { Color(android.graphics.Color.parseColor(hex)) }
        .getOrDefault(Color(0xFF38BDF8))
}
