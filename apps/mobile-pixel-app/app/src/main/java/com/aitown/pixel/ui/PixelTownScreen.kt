package com.aitown.pixel.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.unit.dp
import com.aitown.pixel.BuildConfig
import com.aitown.pixel.net.TownClient
import com.aitown.pixel.protocol.AgentDto
import com.aitown.pixel.protocol.ZoneDto

/**
 * 2D pixel town.
 *
 * Rendering is a plain Compose Canvas: no WebGL, no image assets, so the APK stays
 * tiny and old devices stay smooth. Coordinates come from the same grid the web
 * 3D scene uses, so both views agree on where a building is.
 */
@Composable
fun PixelTownScreen() {
    var tab by remember { mutableIntStateOf(0) }
    var pairingCode by remember { mutableStateOf("") }
    var zones by remember { mutableStateOf(emptyList<ZoneDto>()) }
    var agents by remember { mutableStateOf(emptyList<AgentDto>()) }
    var connLabel by remember { mutableStateOf("离线") }

    // Live subscription. 500ms is the power-saving pulse; the WS ticket is
    // operator-supplied (see PairingPanel), because pairing a device is an
    // owner-authorized action, not something a fresh install can self-issue.
    val wsTicket = BuildConfig.WS_TICKET
    LaunchedEffect(wsTicket) {
        if (wsTicket.isBlank()) return@LaunchedEffect
        TownClient().stream(wsTicket, pulseMs = 500).collect { state ->
            when (state) {
                is TownClient.State.Live -> {
                    zones = state.snapshot.zones
                    agents = state.snapshot.agents
                    connLabel = "在线 ${zones.size} 区"
                }
                is TownClient.State.Connecting -> connLabel = "连接中"
                is TownClient.State.Reconnecting -> connLabel = "重连 ${state.attempt}"
            }
        }
    }

    Surface(modifier = Modifier.fillMaxSize(), color = Color(0xFF070B14)) {
        // safeDrawingPadding keeps the tab row clear of the status bar and the
        // canvas clear of the gesture bar. Without it the system clock and icons
        // paint straight over the tab labels.
        Column(modifier = Modifier.fillMaxSize().safeDrawingPadding()) {
            TabRow(selectedTabIndex = tab, containerColor = Color(0xFF0F172A)) {
                listOf("城镇", "配对", "权限").forEachIndexed { index, label ->
                    Tab(
                        selected = tab == index,
                        onClick = { tab = index },
                        text = { Text(label, color = if (tab == index) Color.Cyan else Color.Gray) },
                    )
                }
            }

            when (tab) {
                0 -> Column {
                    Text(
                        connLabel,
                        color = Color(0xFF64748B),
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                    )
                    TownCanvas(zones = zones, agents = agents)
                }
                1 -> PairingPanel(
                    code = pairingCode,
                    onCodeChange = { pairingCode = it },
                )
                else -> PermissionGuidePanel()
            }
        }
    }
}

@Composable
private fun TownCanvas(zones: List<ZoneDto>, agents: List<AgentDto>) {
    Canvas(modifier = Modifier.fillMaxSize()) {
        drawGround()
        // Before the first snapshot arrives, draw a deterministic placeholder town
        // so the screen is never blank.
        if (zones.isEmpty()) {
            defaultZones().forEach { (x, z) -> drawBuilding(x, z, Color(0xFF1E3A5F)) }
        } else {
            zones.forEach { zone ->
                drawBuilding(
                    zone.gridX.toFloat(),
                    zone.gridZ.toFloat(),
                    parseColor(zone.buildingStyle?.accentHex),
                )
            }
        }
        agents.forEach { agent ->
            val zone = zones.firstOrNull { it.zoneId == agent.currentZoneId }
            drawAgent(
                worldX = zone?.gridX?.toFloat() ?: 0f,
                worldZ = zone?.gridZ?.toFloat() ?: 0f,
                active = agent.lifecycleState != "IDLE",
            )
        }
    }
}

private fun defaultZones(): List<Pair<Float, Float>> =
    listOf(0f to 0f, -4f to 2f, 4f to 2f, 0f to -4f, 2f to 4f)

/** Pixel grid: one world unit is 28dp. */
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

private fun DrawScope.drawBuilding(worldX: Float, worldZ: Float, color: Color) {
    val step = cell()
    val center = centerOf(worldX, worldZ)
    val body = Size(step * 2.4f, step * 2.0f)
    drawRect(
        color = color.copy(alpha = 0.85f),
        topLeft = Offset(center.x - body.width / 2f, center.y - body.height / 2f),
        size = body,
    )
    // Pixel highlight so buildings read as 3D-ish blocks.
    drawRect(
        color = color.copy(alpha = 0.35f),
        topLeft = Offset(center.x - body.width / 2f, center.y - body.height / 2f),
        size = Size(body.width, step * 0.4f),
    )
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
        // Thinking pulse ring.
        drawCircle(
            color = Color(0x66FACC15),
            radius = step * 1.4f,
            center = center,
        )
    }
}

private fun parseColor(hex: String?): Color {
    if (hex == null || !hex.startsWith("#") || hex.length != 7) return Color(0xFF38BDF8)
    return runCatching {
        Color(android.graphics.Color.parseColor(hex))
    }.getOrDefault(Color(0xFF38BDF8))
}

@Composable
private fun PairingPanel(code: String, onCodeChange: (String) -> Unit) {
    Column(
        modifier = Modifier.fillMaxWidth().padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text("输入配对码", color = Color.White, style = MaterialTheme.typography.titleMedium)
        OutlinedTextField(
            value = code,
            onValueChange = { onCodeChange(it.uppercase()) },
            singleLine = true,
            label = { Text("8 位配对码") },
        )
        Button(onClick = { /* PairingApi.pair(code, deviceId) */ }) {
            Text("配对")
        }
    }
}

@Composable
private fun PermissionGuidePanel() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("受限设置解锁（Android 13–15）", color = Color.White)
        listOf(
            "1. 打开系统设置 → 应用 → AI Town Pixel",
            "2. 点右上角 ⋮ → 允许受限设置",
            "3. 返回并授予短信 / 通知使用权",
        ).forEach { Text(it, color = Color(0xFFCBD5E1)) }

        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            listOf("短信", "通知", "电池").forEach { label ->
                Text("● $label", color = Color(0xFF22C55E))
            }
        }
    }
}
