package com.aitown.pixel.ui

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import com.aitown.pixel.net.HandoffApi
import com.aitown.pixel.pairing.CredentialStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The 3-second screen relay (spec §8.1 / §6.3).
 *
 * When a worker needs a person — a captcha, an OTP screen — the phone has to be
 * able to *look at* that screen and *touch* it, not just read a notice. This
 * panel polls the frame the console would show, renders it, and sends a tap back
 * as a percentage of the image so the acting machine's resolution does not have
 * to match.
 *
 * Two limits keep it honest: it polls only while visible (no background
 * streaming of someone's screen), and every send reports the server's own reply,
 * so "tap delivered" is never claimed without one.
 */
@Composable
fun ScreenRelayPanel(
    store: CredentialStore,
    /**
     * The zone that asked for a person.
     *
     * Taken from the `HumanScreenAssist` frame that opened this tab. The old default was a
     * fixed `zone.perception`, so the panel polled a zone that had not asked for help and
     * the tap went to the wrong place — the frame looked plausible and was for someone
     * else's screen.
     */
    zoneId: String,
    /**
     * The task parked in `SUSPENDED_HUMAN_ASSIST`, or null when nothing is parked.
     *
     * `completeHandoff` needs it: without one there is nothing to requeue, and the old
     * call passed `null` from every state, so the button could only ever throw.
     */
    taskId: String?,
) {
    val scope = rememberCoroutineScope()
    val api = remember(store) { HandoffApi(store) }
    var frame by remember { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    var lastError by remember { mutableStateOf<String?>(null) }
    var lastTap by remember { mutableStateOf<String?>(null) }
    var paused by remember { mutableStateOf(false) }
    var polls by remember { mutableStateOf(0) }

    // Poll while this composable is on screen and not paused.
    LaunchedEffect(zoneId, paused) {
        if (paused) return@LaunchedEffect
        while (true) {
            /*
             * `runCatching { … }` is typed explicitly here: the lambda returns a
             * nullable DTO and Kotlin cannot infer the type through
             * `withContext` + `Result` + `onSuccess` in one expression, which is
             * what produced the "cannot infer type" cascade at this call site.
             */
            val attempt: Result<com.aitown.pixel.net.LatestFrameDto?> = runCatching {
                withContext(Dispatchers.IO) { api.latestFrame(zoneId) }
            }
            attempt
                .onSuccess { dto ->
                    polls += 1
                    if (dto == null) {
                        lastError = null
                    } else {
                        /*
                         * `decode` is called on the fully-qualified
                         * `android.util.Base64`: the unqualified name resolves to
                         * `kotlin.io.encoding.Base64` in this Kotlin version,
                         * which has a different signature.
                         */
                        val bytes: ByteArray? = runCatching {
                            android.util.Base64.decode(dto.data, android.util.Base64.DEFAULT)
                        }.getOrNull()
                        val bitmap = if (bytes == null) {
                            null
                        } else {
                            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                        }
                        if (bitmap != null) {
                            frame = bitmap.asImageBitmap()
                            lastError = null
                        }
                    }
                }
                .onFailure { lastError = it.message ?: "读取画面失败" }
            // 3-second cadence: the spec's relay window, and slow enough that a
            // phone on a metered link is not streaming video all day.
            delay(3_000)
        }
    }

    Column(
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text("远程屏控接力", color = Color.White, style = MaterialTheme.typography.titleMedium)
        Text(
            when {
                frame == null && lastError == null -> "等待电脑端画面…（每 3 秒刷新，已轮询 $polls 次）"
                frame == null -> lastError!!
                else -> "点按画面任意位置，坐标按比例回传"
            },
            color = if (frame == null && lastError != null) Color(0xFFF87171) else Color(0xFF94A3B8),
        )

        frame?.let { image ->
            Image(
                bitmap = image,
                contentDescription = "远程画面",
                contentScale = ContentScale.Fit,
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .pointerInput(zoneId) {
                        detectTapGestures { offset ->
                            val w = size.width.toFloat()
                            val h = size.height.toFloat()
                            if (w <= 0f || h <= 0f) return@detectTapGestures
                            val xPct = (offset.x / w * 100f).coerceIn(0f, 100f)
                            val yPct = (offset.y / h * 100f).coerceIn(0f, 100f)
                            scope.launch {
                                runCatching {
                                    withContext(Dispatchers.IO) {
                                        // The task is what makes the tap actionable: without it the
                                        // route cannot tell which parked task the owner touched.
                                        api.sendTap(zoneId, xPct, yPct, taskId)
                                    }
                                }.onSuccess { lastTap = "已回传点按 (${xPct.toInt()}%, ${yPct.toInt()}%)" }
                                    .onFailure { lastTap = "回传失败：${it.message}" }
                            }
                        }
                    },
            )
        }

        lastTap?.let { Text(it, color = Color(0xFF22C55E)) }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = { paused = !paused }) {
                Text(if (paused) "继续刷新" else "暂停刷新")
            }
            /*
             * Disabled with a reason rather than enabled and throwing.
             *
             * `completeHandoff(null)` raises `没有待交还的任务`; a button that always fails is
             * worse than a button that says it has nothing to do.
             */
            Button(
                enabled = taskId != null,
                onClick = {
                    val id = taskId ?: return@Button
                    scope.launch {
                        runCatching { withContext(Dispatchers.IO) { api.completeHandoff(id) } }
                            .onSuccess { lastTap = "已交还 AI" }
                            .onFailure { lastTap = "交还失败：${it.message}" }
                    }
                },
            ) {
                Text(if (taskId == null) "暂无待交还的任务" else "完成验证，交还 AI")
            }
        }
    }
}
