package com.aitown.pixel.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.aitown.pixel.net.ApprovalDto
import com.aitown.pixel.net.ApprovalsApi
import com.aitown.pixel.net.TownClient
import com.aitown.pixel.pairing.CredentialStore
import com.aitown.pixel.pairing.PairingApi
import com.aitown.pixel.protocol.AgentDto
import com.aitown.pixel.protocol.ZoneDto
import com.aitown.pixel.sensor.EdgeUploaderService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 2D pixel town with real pairing, a real permission check and the approval tab.
 *
 * The screen never assumes a server address or a credential: an unpaired install
 * says so and offers the pairing form. Rendering stays a plain Compose Canvas —
 * no WebGL, no image assets.
 */
@Composable
fun PixelTownScreen() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val store = remember { CredentialStore(context) }

    var tab by remember { mutableIntStateOf(0) }
    var zones by remember { mutableStateOf(emptyList<ZoneDto>()) }
    var agents by remember { mutableStateOf(emptyList<AgentDto>()) }
    var connLabel by remember { mutableStateOf("离线") }
    var paired by remember { mutableStateOf(store.isPaired) }

    var permissionItems by remember { mutableStateOf(PermissionInspector.items(context)) }
    // Bumped when the socket says an approval is waiting, so the panel reloads
    // without the owner having to switch tabs.
    var approvalRefresh by remember { mutableIntStateOf(0) }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _source, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                // Re-read every flag: the user may have just changed one in Settings.
                permissionItems = PermissionInspector.items(context)
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val credential = store.credential
    LaunchedEffect(credential, paired) {
        if (!paired || credential.isNullOrBlank()) {
            connLabel = "未配对"
            return@LaunchedEffect
        }
        TownClient(context).stream(credential, pulseMs = 500).collect { state ->
            when (state) {
                is TownClient.State.Live -> {
                    zones = state.snapshot.zones
                    agents = state.snapshot.agents
                    connLabel = "在线 " + zones.size + " 区"
                }
                is TownClient.State.Connecting -> connLabel = "连接中"
                is TownClient.State.Reconnecting -> connLabel = "重连 " + state.attempt
                is TownClient.State.ApprovalRequested -> {
                    // A worker is blocked on a person: bring the approval tab up
                    // rather than waiting for the owner to go looking.
                    tab = 3
                    approvalRefresh += 1
                }
                is TownClient.State.AgentChanged -> {
                    val updated = state.agent
                    agents = agents.map { if (it.agentId == updated.agentId) updated else it }
                        .ifEmpty { listOf(updated) }
                }
            }
        }
    }

    Surface(modifier = Modifier.fillMaxSize(), color = Color(0xFF070B14)) {
        Column(modifier = Modifier.fillMaxSize().safeDrawingPadding()) {
            TabRow(selectedTabIndex = tab, containerColor = Color(0xFF0F172A)) {
                listOf("城镇", "配对", "权限", "审批").forEachIndexed { index, label ->
                    Tab(
                        selected = tab == index,
                        onClick = { tab = index },
                        text = {
                            Text(label, color = if (tab == index) Color.Cyan else Color.Gray)
                        },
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
                    TownCanvas(zones = zones, agents = agents, modifier = Modifier.fillMaxSize())
                }
                1 -> PairingPanel(
                    paired = paired,
                    store = store,
                    onPaired = {
                        paired = true
                        EdgeUploaderService.start(context)
                    },
                )
                2 -> PermissionPanel(items = permissionItems, onRefresh = {
                    permissionItems = PermissionInspector.items(context)
                })
                else -> ApprovalPanel(store = store, refreshKey = approvalRefresh)
            }
        }
    }
}

@Composable
private fun TownCanvas(
    zones: List<ZoneDto>,
    agents: List<AgentDto>,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier) {
        drawGround()
        val drawn = if (zones.isEmpty()) emptyList() else zones
        drawn.forEach { zone ->
            drawBuilding(
                worldX = zone.gridX.toFloat(),
                worldZ = zone.gridZ.toFloat(),
                color = parseColor(zone.buildingStyle?.accentHex),
            )
        }
        agents.forEach { agent ->
            val zone = drawn.firstOrNull { it.zoneId == agent.currentZoneId }
            drawAgent(
                worldX = zone?.gridX?.toFloat() ?: 0f,
                worldZ = zone?.gridZ?.toFloat() ?: 0f,
                active = agent.lifecycleState != "IDLE",
            )
        }
    }
}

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

private fun DrawScope.drawBuilding(worldX: Float, worldZ: Float, color: Color) {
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

/**
 * The pairing form: a server address and an 8-digit code.
 *
 * No default host is offered. An empty address means "not configured", and the
 * form says so rather than pointing at a placeholder domain that would fail with
 * a network error the owner cannot diagnose.
 */
@Composable
private fun PairingPanel(
    paired: Boolean,
    store: CredentialStore,
    onPaired: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var serverUrl by remember { mutableStateOf(store.serverUrl.orEmpty()) }
    var code by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text(
            if (paired) "已配对 · " + (store.deviceId ?: "") else "未配对",
            color = if (paired) Color(0xFF22C55E) else Color(0xFFF59E0B),
            style = MaterialTheme.typography.titleMedium,
        )

        OutlinedTextField(
            value = serverUrl,
            onValueChange = { serverUrl = it.trim() },
            singleLine = true,
            label = { Text("服务器地址 http(s)://…") },
            modifier = Modifier.fillMaxWidth(),
        )

        OutlinedTextField(
            value = code,
            onValueChange = { code = it.uppercase().filter { ch -> ch.isLetterOrDigit() } },
            singleLine = true,
            label = { Text("8 位配对码") },
            modifier = Modifier.fillMaxWidth(),
        )

        if (error != null) {
            Text(error!!, color = Color(0xFFF87171))
        }

        /*
         * The button reports why it is inert.
         *
         * A disabled Compose button looks identical to one whose click handler
         * never ran, and the pairing screen had no other signal: an operator
         * could type a code the field silently rejected and the only feedback was
         * nothing happening. Showing the two gate conditions makes the failure
         * legible from the screen alone.
         */
        if (!busy && (serverUrl.isBlank() || code.length != 8)) {
            Text(
                "填写服务器地址与 8 位配对码后可配对（当前 ${code.length}/8）",
                color = Color(0xFF94A3B8),
            )
        }

        Button(
            enabled = !busy && serverUrl.isNotBlank() && code.length == 8,
            onClick = {
                busy = true
                error = null
                scope.launch {
                    val result = withContext(Dispatchers.IO) {
                        runCatching { PairingApi.pair(serverUrl, code) }
                    }
                    busy = false
                    result.onSuccess { response ->
                        store.save(
                            serverUrl = serverUrl,
                            deviceId = response.deviceId,
                            clientSecret = response.clientSecret,
                            credential = response.credential,
                        )
                        code = ""
                        onPaired()
                    }.onFailure { err ->
                        // Show the server's own message; a generic "failed" hides
                        // whether the code was wrong or the host was unreachable.
                        error = err.message ?: "配对失败"
                    }
                }
            },
        ) {
            Text(if (busy) "配对中…" else "配对")
        }

        if (paired) {
            OutlinedButton(onClick = {
                store.clear()
                error = "已清除本机凭据"
            }) {
                Text("清除本机凭据")
            }
        }
    }
}

/**
 * The permission check: real state, a real jump button per item, and the adb
 * command for unlocking restricted settings.
 */
@Composable
private fun PermissionPanel(items: List<PermissionItem>, onRefresh: () -> Unit) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("权限体检", color = Color.White, style = MaterialTheme.typography.titleMedium)

        items.forEach { item ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(item.label, color = Color(0xFFCBD5E1))
                Text(
                    when (item.status) {
                        PermissionStatus.GRANTED -> "已授予"
                        PermissionStatus.DENIED -> "未授予"
                        PermissionStatus.UNSUPPORTED -> "不支持"
                    },
                    color = when (item.status) {
                        PermissionStatus.GRANTED -> Color(0xFF22C55E)
                        PermissionStatus.DENIED -> Color(0xFFF87171)
                        PermissionStatus.UNSUPPORTED -> Color(0xFF94A3B8)
                    },
                )
            }
            OutlinedButton(
                onClick = { runCatching { item.openSettings(context) } },
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("打开系统设置")
            }
        }

        OutlinedButton(
            onClick = {
                clipboard.setText(
                    AnnotatedString(PermissionInspector.restrictedSettingsCommand(context)),
                )
            },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text("复制受限设置解锁命令")
        }

        Button(onClick = onRefresh, modifier = Modifier.fillMaxWidth()) {
            Text("重新体检")
        }
    }
}

/**
 * The approval tab: the real pending queue, with a decision per row.
 *
 * It used to list zones and call itself "approvals" — a placeholder that could
 * never approve anything. Rows come from `GET /api/approvals?status=PENDING` and
 * the two buttons reach `POST /api/approvals/:id/decide`, so a worker blocked on
 * a captcha can be released from the phone the owner is actually holding.
 */
@Composable
private fun ApprovalPanel(store: CredentialStore, refreshKey: Int) {
    val scope = rememberCoroutineScope()
    var approvals by remember { mutableStateOf(emptyList<ApprovalDto>()) }
    var error by remember { mutableStateOf<String?>(null) }
    var busyId by remember { mutableStateOf<String?>(null) }
    var reloads by remember { mutableIntStateOf(0) }

    LaunchedEffect(refreshKey, reloads) {
        if (!store.isPaired) {
            error = "未配对：先在配对页填写地址与配对码"
            approvals = emptyList()
            return@LaunchedEffect
        }
        error = null
        runCatching { withContext(Dispatchers.IO) { ApprovalsApi(store).pending() } }
            .onSuccess { approvals = it }
            .onFailure { error = it.message ?: "读取失败" }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text("待办审批", color = Color.White, style = MaterialTheme.typography.titleMedium)
        error?.let { Text(it, color = Color(0xFFF87171)) }
        if (approvals.isEmpty() && error == null) {
            Text("没有等待中的审批", color = Color(0xFF94A3B8))
        }

        approvals.forEach { approval ->
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(approval.riskCategory, color = Color(0xFF38BDF8))
                Text(approval.actionSummary, color = Color(0xFFE2E8F0))
                Text(
                    listOfNotNull(approval.zoneId, approval.taskId?.take(8)).joinToString(" · "),
                    color = Color(0xFF64748B),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        enabled = busyId == null,
                        onClick = {
                            busyId = approval.approvalId
                            scope.launch {
                                runCatching {
                                    withContext(Dispatchers.IO) {
                                        ApprovalsApi(store).decide(approval.approvalId, true)
                                    }
                                }.onSuccess {
                                    approvals = approvals.filterNot {
                                        it.approvalId == approval.approvalId
                                    }
                                }.onFailure { error = it.message ?: "提交失败" }
                                busyId = null
                            }
                        },
                    ) { Text("批准") }
                    OutlinedButton(
                        enabled = busyId == null,
                        onClick = {
                            busyId = approval.approvalId
                            scope.launch {
                                runCatching {
                                    withContext(Dispatchers.IO) {
                                        ApprovalsApi(store).decide(approval.approvalId, false)
                                    }
                                }.onSuccess {
                                    approvals = approvals.filterNot {
                                        it.approvalId == approval.approvalId
                                    }
                                }.onFailure { error = it.message ?: "提交失败" }
                                busyId = null
                            }
                        },
                    ) { Text("驳回") }
                }
            }
        }

        OutlinedButton(
            onClick = { reloads += 1 },
            modifier = Modifier.fillMaxWidth(),
        ) { Text("刷新") }
    }
}
