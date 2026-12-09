package com.aitown.pixel.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import com.aitown.pixel.net.AdbBridge

/**
 * The three-step wizard for enabling "restricted settings" and wireless ADB.
 *
 * Android 13+ hides `ACCESS_RESTRICTED_SETTINGS` behind a per-app switch that is
 * buried three levels deep, and there was only a "copy this command" button — the
 * most common failure was an operator not knowing where the switch lived. This
 * walks it: read the state, open the exact page, then verify.
 *
 * The wireless ADB step asks for the pairing port and code the OS shows and posts
 * `adb pair` over the loopback; that is why it needs the user to read two numbers
 * off the developer screen rather than anything privileged.
 */
@Composable
fun RestrictedSettingsWizard() {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    var step by remember { mutableIntStateOf(0) }
    var refresh by remember { mutableIntStateOf(0) }

    // `refresh` is in the key so re-entering the step re-reads the real state.
    val restrictedGranted = remember(refresh) { restrictedSettingsGranted(context) }
    val adbEnabled = remember(refresh) { Settings.Global.getInt(context.contentResolver, Settings.Global.ADB_ENABLED, 0) == 1 }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("受限设置解锁向导（3 步）", color = Color.White, style = MaterialTheme.typography.titleMedium)
        Text(
            if (restrictedGranted) "受限设置：已允许" else "受限设置：未允许",
            color = if (restrictedGranted) Color(0xFF22C55E) else Color(0xFFF59E0B),
        )

        stepCard(
            index = 1,
            title = "打开本应用的「受限设置」页",
            body = "系统设置 → 应用 → AI Town Pixel → 右上角菜单 → 允许受限制的设置",
            done = restrictedGranted,
        ) {
            OutlinedButton(
                onClick = {
                    runCatching {
                        context.startActivity(
                            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                                data = Uri.fromParts("package", context.packageName, null)
                                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            },
                        )
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            ) { Text("打开应用详情页") }
        }

        stepCard(
            index = 2,
            title = "用 adb 直接授权（可选，最省事）",
            body = "电脑与手机同网，执行：adb shell appops set ${context.packageName} ACCESS_RESTRICTED_SETTINGS allow",
            done = false,
        ) {
            OutlinedButton(
                onClick = {
                    clipboard.setText(
                        AnnotatedString(
                            "adb shell appops set ${context.packageName} ACCESS_RESTRICTED_SETTINGS allow",
                        ),
                    )
                },
                modifier = Modifier.fillMaxWidth(),
            ) { Text("复制命令") }
        }

        stepCard(
            index = 3,
            title = "无线调试配对（用于无线 ADB 控制）",
            body = if (adbEnabled) {
                "无线调试：已开启。在「无线调试 → 使用配对码配对设备」里读取端口与 6 位码，填到下面。"
            } else {
                "无线调试：未开启。开发者选项 → 无线调试 → 打开。"
            },
            done = adbEnabled,
        ) {
            WirelessAdbForm(context = context)
        }

        Button(onClick = { refresh += 1 }, modifier = Modifier.fillMaxWidth()) {
            Text("重新检查")
        }
    }
}

@Composable
private fun stepCard(
    index: Int,
    title: String,
    body: String,
    done: Boolean,
    action: @Composable () -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            "第 $index 步 · $title" + if (done) "（已完成）" else "",
            color = if (done) Color(0xFF22C55E) else Color(0xFF38BDF8),
        )
        Text(body, color = Color(0xFFCBD5E1))
        action()
    }
}

@Composable
private fun WirelessAdbForm(context: Context) {
    var port by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var result by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        androidx.compose.material3.OutlinedTextField(
            value = port,
            onValueChange = { port = it.filter { ch -> ch.isDigit() }.take(5) },
            singleLine = true,
            label = { Text("配对端口") },
            modifier = Modifier.fillMaxWidth(),
        )
        androidx.compose.material3.OutlinedTextField(
            value = code,
            onValueChange = { code = it.filter { ch -> ch.isDigit() }.take(6) },
            singleLine = true,
            label = { Text("6 位配对码") },
            modifier = Modifier.fillMaxWidth(),
        )
        Button(
            enabled = !busy && port.length in 4..5 && code.length == 6,
            onClick = {
                busy = true
                result = null
                // The bridge runs `adb pair` over loopback; it is a local process
                // on a developer-enabled device, not a privileged API.
                Thread {
                    val outcome = AdbBridge.pair(context, port.toInt(), code)
                    result = outcome
                    busy = false
                }.start()
            },
            modifier = Modifier.fillMaxWidth(),
        ) { Text(if (busy) "配对中…" else "执行无线配对") }
        result?.let { Text(it, color = Color(0xFF94A3B8)) }
        if (!AdbBridge.isAvailable) {
            Text(
                "本机没有可用的 adb 服务（需要系统镜像带 adb 或已安装 Termux:adb）。这一步可跳过，用电脑执行第 2 步命令。",
                color = Color(0xFFF59E0B),
            )
        }
    }
}

/**
 * Reads whether this app may change restricted settings.
 *
 * `appops get` is the only public answer; the Settings switch writes exactly this
 * op. A failure to read is reported as not-granted, never as granted.
 */
private fun restrictedSettingsGranted(context: Context): Boolean {
    return runCatching {
        val ops = context.getSystemService(Context.APP_OPS_SERVICE) as? android.app.AppOpsManager
        val mode = ops?.unsafeCheckOpNoThrow(
            "android:access_restricted_settings",
            android.os.Process.myUid(),
            context.packageName,
        )
        mode == android.app.AppOpsManager.MODE_ALLOWED
    }.getOrDefault(false)
}
