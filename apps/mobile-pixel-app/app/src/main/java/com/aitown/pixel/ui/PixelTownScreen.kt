package com.aitown.pixel.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.aitown.pixel.net.ApprovalDto
import com.aitown.pixel.net.ApprovalsApi
import com.aitown.pixel.net.ChatHistoryApi
import com.aitown.pixel.net.ChatMessageDto
import com.aitown.pixel.net.ChatMode
import com.aitown.pixel.net.DirectiveApi
import com.aitown.pixel.net.TownClient
import com.aitown.pixel.net.WorldApi
import com.aitown.pixel.pairing.CredentialStore
import com.aitown.pixel.pairing.PairingApi
import com.aitown.pixel.pairing.QrScannerPanel
import com.aitown.pixel.pairing.ScanResult
import com.aitown.pixel.protocol.AgentDto
import com.aitown.pixel.protocol.ZoneDto
import com.aitown.pixel.sensor.EdgeUploaderService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 2D pixel town: pairing (form or QR), the canvas, the report, the relay, the
 * wizard and approvals.
 *
 * Tabs are ordered by what is time-critical from a phone: approvals come second
 * because a worker blocked on a person is the only thing that cannot wait.
 */
@Composable
fun PixelTownScreen() {
    val context = LocalContext.current
    val store = remember { CredentialStore(context) }

    var tab by remember { mutableIntStateOf(0) }
    var zones by remember { mutableStateOf(emptyList<ZoneDto>()) }
    var agents by remember { mutableStateOf(emptyList<AgentDto>()) }
    var connLabel by remember { mutableStateOf("离线") }
    var paired by remember { mutableStateOf(store.isPaired) }
    // Observable credential: re-pairing without restarting the process must
    // reconnect both websockets, not keep streaming with the old server's secret.
    var credential by remember { mutableStateOf(store.credential) }

    var permissionItems by remember { mutableStateOf(PermissionInspector.items(context)) }
    var approvalRefresh by remember { mutableIntStateOf(0) }
    var openZone by remember { mutableStateOf<ZoneDto?>(null) }
    var openAgent by remember { mutableStateOf<AgentDto?>(null) }

    /*
     * Pulse stream state. These are the frames the canvas needs to show motion:
     * the orbs currently in flight, the bridges currently lit, and the matrix tail.
     * They are kept here rather than inside the canvas because a rebuild of the
     * canvas must not lose them.
     */
    var orbs by remember { mutableStateOf(emptyList<TownClient.State.OrbFired>()) }
    var bridges by remember { mutableStateOf(emptyMap<String, TownClient.State.SessionChanged>()) }
    var matrixLines by remember { mutableStateOf(emptyList<String>()) }
    var drawerOpen by remember { mutableStateOf(false) }
    var screenAssist by remember { mutableStateOf<TownClient.State.HumanScreenAssist?>(null) }

    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _source, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                permissionItems = PermissionInspector.items(context)
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    /*
     * REST first, socket second. The socket ticket is single-use and never made
     * it into this client, so a freshly opened app painted nothing until the next
     * snapshot frame happened to arrive. The REST snapshot makes the first paint
     * immediate and demotes the socket to an update channel.
     */
    LaunchedEffect(paired) {
        if (!paired) return@LaunchedEffect
        /*
         * A paired cold start must restart the edge uploader.
         *
         * It was only started from the pairing button's callback, so after a reboot the app
         * opened, showed it was paired, and quietly uploaded nothing until the owner re-paired.
         */
        EdgeUploaderService.start(context)
        runCatching { withContext(Dispatchers.IO) { WorldApi(store).snapshot() } }
            .onSuccess { snap ->
                zones = snap.zones
                agents = snap.agents
                connLabel = "在线 " + zones.size + " 区"
            }
    }

    /*
     * `drawerOpen` is part of the key on purpose: the pulse rate rides in the
     * websocket URL, so switching from 500ms to 150ms is a reconnect. The effect
     * cancels the old socket and opens the new one; without the key the drawer
     * would keep the idle cadence and the 150ms control would be a no-op.
     */
    LaunchedEffect(credential, paired, drawerOpen) {
        val activeCredential = credential
        if (!paired || activeCredential.isNullOrBlank()) {
            connLabel = "未配对"
            return@LaunchedEffect
        }
        val rate = if (drawerOpen) TownClient.PulseRate.DRAWER else TownClient.PulseRate.MOBILE
        TownClient(context).stream(activeCredential, rate).collect { state ->
            when (state) {
                is TownClient.State.Live -> {
                    zones = state.snapshot.zones
                    agents = state.snapshot.agents
                    connLabel = "在线 " + zones.size + " 区"
                }
                is TownClient.State.Connecting -> connLabel = "连接中"
                is TownClient.State.Reconnecting -> connLabel = "重连 " + state.attempt
                is TownClient.State.ApprovalRequested -> {
                    tab = 1
                    approvalRefresh += 1
                }
                is TownClient.State.AgentChanged -> {
                    val updated = state.agent
                    agents = agents.map { if (it.agentId == updated.agentId) updated else it }
                        .ifEmpty { listOf(updated) }
                }
                is TownClient.State.ZoneRegistered -> {
                    // The nested row is the one the canvas draws; a frame without
                    // it still refreshes the list so the count stays honest.
                    val zone = state.zone
                    zones = if (zone == null) {
                        zones
                    } else {
                        zones.filterNot { it.zoneId == zone.zoneId } + zone
                    }
                    if (zone != null) connLabel = "在线 " + zones.size + " 区"
                }
                is TownClient.State.OrbFired -> {
                    // A short tail rather than an unbounded list: an orb is gone
                    // once it lands, and a phone left on for hours must not grow.
                    orbs = (orbs + state).takeLast(6)
                }
                is TownClient.State.SessionChanged -> {
                    val key = state.agentId.ifBlank { state.fromZoneId + "->" + state.toZoneId }
                    bridges = if (state.connected) {
                        bridges + (key to state)
                    } else {
                        bridges - key
                    }
                }
                is TownClient.State.HumanScreenAssist -> {
                    screenAssist = state
                    tab = 3
                }
                is TownClient.State.CyberPulse -> {
                    matrixLines = (matrixLines + state.text).takeLast(40)
                }
                is TownClient.State.WorkEvent -> {
                    matrixLines = (matrixLines + "[${state.type}] ${state.resourceRef} -> ${state.state}").takeLast(40)
                }
                is TownClient.State.AlertEvent -> {
                    matrixLines = (matrixLines + "[ALERT:${state.type}] ${state.reason}").takeLast(40)
                    if (state.type == "APPROVAL_DECIDED") approvalRefresh += 1
                    if (state.type == "TOWN_STOPPED") connLabel = "全镇急停"
                }
            }
        }
    }

    Surface(modifier = Modifier.fillMaxSize(), color = Color(0xFF070B14)) {
        Column(modifier = Modifier.fillMaxSize().safeDrawingPadding()) {
            TabRow(selectedTabIndex = tab, containerColor = Color(0xFF0F172A)) {
                listOf("城镇", "审批", "战报", "接力", "配对", "权限").forEachIndexed { index, label ->
                    Tab(
                        selected = tab == index,
                        onClick = { tab = index },
                        text = { Text(label, color = if (tab == index) Color.Cyan else Color.Gray) },
                    )
                }
            }

            when (tab) {
                0 -> Column {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            connLabel,
                            color = Color(0xFF64748B),
                            modifier = Modifier.weight(1f),
                        )
                        /*
                         * The matrix drawer: its own cadence, and the only place the
                         * town's telemetry is visible on a phone. The label carries
                         * the rate so the toggle's effect is legible without a
                         * tooltip.
                         */
                        TextButton(onClick = { drawerOpen = !drawerOpen }) {
                            Text(
                                if (drawerOpen) "矩阵 150ms" else "矩阵 500ms",
                                color = if (drawerOpen) Color(0xFF67E8F9) else Color(0xFF64748B),
                            )
                        }
                    }
                    if (drawerOpen) {
                        MatrixDrawer(lines = matrixLines, modifier = Modifier.weight(0.35f))
                    }
                    TownCanvas(
                        zones = zones,
                        agents = agents,
                        orbs = orbs,
                        bridges = bridges.values.toList(),
                        modifier = Modifier.weight(1f),
                        onZoneTapped = { openZone = it },
                        onAgentTapped = { openAgent = it },
                    )
                    screenAssist?.let { assist ->
                        Text(
                            "人工协助：" + (assist.reason.ifBlank { assist.zoneId }),
                            color = Color(0xFFFCA5A5),
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                        )
                    }
                }
                1 -> ApprovalPanel(store = store, refreshKey = approvalRefresh)
                2 -> MobileReportPanel(store = store)
                // Both come from the frame that opened this tab; before, the panel got
                // neither, so it polled a hardcoded zone and the handoff button could only throw.
                3 -> ScreenRelayPanel(
                    store = store,
                    zoneId = screenAssist?.zoneId ?: "zone.perception",
                    taskId = screenAssist?.taskId,
                )
                4 -> PairingPanel(
                    paired = paired,
                    store = store,
                    onPaired = {
                        credential = store.credential
                        paired = true
                        EdgeUploaderService.start(context)
                    },
                    onUnpaired = {
                        credential = null
                        paired = false
                    },
                )
                5 -> Column(
                    modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()),
                ) {
                    PermissionPanel(items = permissionItems, onRefresh = {
                        permissionItems = PermissionInspector.items(context)
                    })
                    RestrictedSettingsWizard()
                }
            }
        }
    }

    openZone?.let { zone ->
        EntitySheet(
            title = zone.displayName,
            lines = listOf(
                "类型：" + zone.category,
                "适配器：" + zone.adapterType,
                "坐标：(" + zone.gridX + ", " + zone.gridZ + ")",
            ),
            /*
             * A zone has no inbox of its own; its manager does. The sentinel is the
             * role that watches zones and routes a message about one, so a zone tap
             * is addressed there — but it is still a DIRECTIVE, not a side
             * conversation, because the owner is asking for something to happen.
             */
            recipientId = "sentinel",
            recipientLabel = "发给感知哨兵",
            store = store,
            onDismiss = { openZone = null },
        )
    }
    openAgent?.let { agent ->
        EntitySheet(
            title = agent.displayName,
            lines = listOf(
                "角色：" + agent.role,
                "状态：" + agent.lifecycleState,
                "所在：" + agent.currentZoneId,
            ),
            // A tapped villager is the recipient. Sending it to the sentinel made
            // every phone message land on one agent regardless of who was tapped.
            recipientId = agent.agentId,
            recipientLabel = "发给" + agent.displayName,
            store = store,
            onDismiss = { openAgent = null },
        )
    }
}

/**
 * The sheet a tapped entity opens.
 *
 * It can send one line to one agent as a directive, which is the only channel the
 * phone has into the town. The message names what was tapped, so the recipient
 * knows whether the owner means a zone or a villager without another round trip.
 *
 * It also reads the recipient's own history. A send box with no history is a
 * channel the owner cannot check: the directive goes out and nothing visible
 * comes back, so "已发送" was the last thing the phone could ever tell them.
 */
@Composable
private fun EntitySheet(
    title: String,
    lines: List<String>,
    recipientId: String,
    recipientLabel: String,
    store: CredentialStore,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var message by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var outcome by remember { mutableStateOf<String?>(null) }
    /*
     * DIRECTIVE by default, because that is what the sheet did before and it is the right
     * reading of "tell this agent something". SIDEBAND is the read-only conversation the
     * server already supports; without a control it was unreachable from the phone, so
     * every question also became an instruction.
     */
    var mode by remember { mutableStateOf(ChatMode.DIRECTIVE) }
    var history by remember { mutableStateOf<List<ChatMessageDto>>(emptyList()) }
    var historyError by remember { mutableStateOf<String?>(null) }
    var historyTick by remember { mutableIntStateOf(0) }

    LaunchedEffect(recipientId, historyTick) {
        runCatching { withContext(Dispatchers.IO) { ChatHistoryApi(store).history(recipientId) } }
            .onSuccess {
                history = it
                historyError = null
            }
            .onFailure { historyError = it.message ?: "读取失败" }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                lines.forEach { Text(it, color = Color(0xFFCBD5E1)) }
                /*
                 * The tail of the conversation, oldest first. Only the content is
                 * shown: sender and mode are already implied by the side of the row
                 * and the colour, and a label above every line would double the
                 * height of a sheet on a phone.
                 */
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 220.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (history.isEmpty() && historyError == null) {
                        Text("暂无对话", color = Color(0xFF475569))
                    }
                    historyError?.let { Text("历史读取失败：" + it, color = Color(0xFFFCA5A5)) }
                    history.forEach { row ->
                        val mine = row.senderType == "OWNER" || row.senderType == "USER"
                        Text(
                            row.content,
                            color = if (mine) Color(0xFF7DD3FC) else Color(0xFFCBD5E1),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf(ChatMode.DIRECTIVE to "指令", ChatMode.SIDEBAND to "讨论").forEach { (value, label) ->
                        val selected = mode == value
                        FilterChip(
                            selected = selected,
                            onClick = { mode = value },
                            label = { Text(label) },
                        )
                    }
                }
                OutlinedTextField(
                    value = message,
                    onValueChange = { message = it },
                    label = { Text(recipientLabel) },
                    modifier = Modifier.fillMaxWidth(),
                )
                outcome?.let { Text(it, color = Color(0xFF94A3B8)) }
            }
        },
        confirmButton = {
            Button(
                enabled = !busy && message.isNotBlank(),
                onClick = {
                    busy = true
                    outcome = null
                    scope.launch {
                        runCatching {
                            withContext(Dispatchers.IO) {
                                /*
                                 * The directive prefix belongs to DIRECTIVE only: a SIDEBAND
                                 * message is a question and must not be read as an order at
                                 * the worker's next step boundary.
                                 */
                                DirectiveApi(store).send(
                                    recipientId,
                                    if (mode == ChatMode.DIRECTIVE) "[UI] " + title + "：" + message else message,
                                    mode,
                                )
                            }
                        }.onSuccess {
                            outcome = "已发送"
                            message = ""
                            // Re-read so the directive the owner just sent is
                            // visible in the sheet it was sent from.
                            historyTick += 1
                        }.onFailure { outcome = "发送失败：" + (it.message ?: "未知错误") }
                        busy = false
                    }
                },
            ) { Text(if (busy) "发送中…" else "发送") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("关闭") }
        },
    )
}

/**
 * The matrix drawer: the town's own telemetry, newest at the bottom.
 *
 * It exists for the 150ms cadence — the same stream the console's waterfall shows.
 * A phone left on the idle rate keeps its radio quiet; opening this asks the
 * server for the town's real tempo and shows the lines it sends back.
 */
@Composable
private fun MatrixDrawer(lines: List<String>, modifier: Modifier = Modifier) {
    val scroll = rememberScrollState()
    // Follow the tail: a telemetry pane that stays at the top is a frozen picture.
    LaunchedEffect(lines.size) {
        scroll.animateScrollTo(scroll.maxValue)
    }
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp)
            .verticalScroll(scroll),
        verticalArrangement = Arrangement.spacedBy(1.dp),
    ) {
        if (lines.isEmpty()) {
            Text("等待脉冲", color = Color(0xFF475569), fontFamily = FontFamily.Monospace)
            return@Column
        }
        lines.forEach { line ->
            Text(
                line,
                color = Color(0xFF67E8F9),
                fontFamily = FontFamily.Monospace,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

/**
 * The pairing form: a server address and an 8-digit code, or a QR scan.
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
    /** Called after the credential is cleared, so the screen stops claiming to be paired. */
    onUnpaired: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var serverUrl by remember { mutableStateOf(store.serverUrl.orEmpty()) }
    var code by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var scanning by remember { mutableStateOf(false) }

    fun submit() {
        busy = true
        error = null
        scope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching { PairingApi.pair(serverUrl, code) }
            }
            busy = false
            result.onSuccess { response ->
                store.save(
                    // Persist the normalised base, not the raw typed string: a
                    // trailing slash or pasted `/api` path would otherwise make
                    // the edge socket URL `ws://host//ws/edge` or `.../api/ws/edge`.
                    serverUrl = runCatching { PairingApi.normalizeBase(serverUrl) }.getOrDefault(serverUrl),
                    deviceId = response.deviceId,
                    clientSecret = response.clientSecret,
                    credential = response.credential,
                )
                code = ""
                onPaired()
            }.onFailure { err ->
                // Show the server's own message: a generic "failed" hides whether
                // the code was wrong or the host was unreachable.
                error = err.message ?: "配对失败"
            }
        }
    }

    if (scanning) {
        QrScannerPanel(
            onScanned = { result ->
                scanning = false
                when (result) {
                    is ScanResult.Payload -> {
                        // The QR carries exactly what the form would have been
                        // typed into, so both fields fill and pairing starts.
                        serverUrl = result.serverUrl
                        code = result.pairingCode
                        submit()
                    }
                    is ScanResult.Failed -> error = result.reason
                }
            },
            onCancel = { scanning = false },
        )
        return
    }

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

        Button(onClick = { scanning = true }, modifier = Modifier.fillMaxWidth()) {
            Text("扫描二维码配对")
        }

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
         * The button reports why it is inert: a disabled Compose button looks
         * identical to one whose handler never ran, and the only other feedback
         * was nothing happening.
         */
        if (!busy && (serverUrl.isBlank() || code.length != 8)) {
            Text(
                "填写服务器地址与 8 位配对码后可配对（当前 ${code.length}/8）",
                color = Color(0xFF94A3B8),
            )
        }

        Button(
            enabled = !busy && serverUrl.isNotBlank() && code.length == 8,
            onClick = { submit() },
        ) {
            Text(if (busy) "配对中…" else "配对")
        }

        if (paired) {
            OutlinedButton(onClick = {
                store.clear()
                /*
                 * The parent owns the `paired` flag, so it has to be told. `store.clear()`
                 * only deleted the credential: the header kept rendering
                 * `已配对 · <deviceId>` and every request then failed with `未配对`.
                 */
                onUnpaired()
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
            .fillMaxWidth()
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
 * Rows come from `GET /api/approvals?status=PENDING` and the two buttons reach
 * `POST /api/approvals/:id/decide`, so a worker blocked on a captcha can be
 * released from the phone the owner is actually holding.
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
            fun decide(approved: Boolean) {
                busyId = approval.approvalId
                scope.launch {
                    runCatching {
                        withContext(Dispatchers.IO) {
                            ApprovalsApi(store).decide(approval.approvalId, approved)
                        }
                    }.onSuccess {
                        approvals = approvals.filterNot { it.approvalId == approval.approvalId }
                    }.onFailure { error = it.message ?: "提交失败" }
                    busyId = null
                }
            }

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
                    Button(enabled = busyId == null, onClick = { decide(true) }) { Text("批准") }
                    OutlinedButton(enabled = busyId == null, onClick = { decide(false) }) { Text("驳回") }
                }
            }
        }

        OutlinedButton(
            onClick = { reloads += 1 },
            modifier = Modifier.fillMaxWidth(),
        ) { Text("刷新") }
    }
}
