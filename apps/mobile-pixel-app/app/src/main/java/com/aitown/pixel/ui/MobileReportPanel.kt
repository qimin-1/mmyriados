package com.aitown.pixel.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.aitown.pixel.net.TelemetryApi
import com.aitown.pixel.pairing.CredentialStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * The phone's data report (spec §8.2 item 3).
 *
 * The mobile app had no report at all: the numbers existed on the console and the
 * phone could only watch the pixel town. This reads `/api/telemetry/overview`
 * and draws the same facts — today's tokens, task counts, pass rate, and the
 * hourly pulse — as bars scaled to the real maximum.
 *
 * The bars are absolute, not normalised per day: a two-token hour must look like
 * a two-token hour next to a two-million-token one, or the chart flatters a dead
 * town.
 */
@Composable
fun MobileReportPanel(store: CredentialStore) {
    val context = LocalContext.current
    var report by remember { mutableStateOf<TelemetryApi.Report?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(true) }

    androidx.compose.runtime.LaunchedEffect(Unit) {
        loading = true
        runCatching { withContext(Dispatchers.IO) { TelemetryApi(store).overview() } }
            .onSuccess { report = it; error = null }
            .onFailure { error = it.message ?: "读取失败" }
        loading = false
    }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("数据战报", color = Color.White, style = MaterialTheme.typography.titleMedium)
        when {
            loading -> Text("读取中…", color = Color(0xFF94A3B8))
            error != null -> Text(error!!, color = Color(0xFFF87171))
            report == null -> Text("没有数据", color = Color(0xFF94A3B8))
            else -> {
                val r = report!!
                Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    stat("今日算力", r.totalTokensToday.toString())
                    stat("累计任务", r.totalTasks.toString())
                    stat("通过率", r.successRate?.let { "${(it * 100).toInt()}%" } ?: "—")
                }
                Text("分时段算力脉搏", color = Color(0xFFCBD5E1))
                HourlyBars(
                    series = r.hourlySeries,
                    modifier = Modifier.fillMaxWidth().height(140.dp),
                )
                if (r.hourlySeries.isEmpty()) {
                    Text("今日尚无激活记录", color = Color(0xFF94A3B8))
                }
            }
        }
    }
}

@Composable
private fun stat(label: String, value: String) {
    Column {
        Text(label, color = Color(0xFF64748B))
        Text(value, color = Color(0xFF38BDF8), style = MaterialTheme.typography.headlineSmall)
    }
}

/**
 * Bars for the hourly series, scaled to the largest value in it.
 *
 * A single non-zero hour is drawn at full height rather than as a zero-width
 * sliver, because "one hour had all the traffic" is the fact being shown.
 */
@Composable
private fun HourlyBars(series: List<Pair<String, Long>>, modifier: Modifier = Modifier) {
    if (series.isEmpty()) {
        Canvas(modifier = modifier) {}
        return
    }
    val max = series.maxOf { it.second }.coerceAtLeast(1L)
    Canvas(modifier = modifier) {
        val slot = size.width / series.size
        val barWidth = (slot * 0.6f).coerceAtMost(28f)
        series.forEachIndexed { index, (_, value) ->
            val ratio = value.toFloat() / max.toFloat()
            val barHeight = size.height * 0.8f * ratio
            val left = index * slot + (slot - barWidth) / 2f
            drawRect(
                color = Color(0xFF38BDF8),
                topLeft = Offset(left, size.height - barHeight),
                size = Size(barWidth, barHeight),
            )
        }
    }
}
