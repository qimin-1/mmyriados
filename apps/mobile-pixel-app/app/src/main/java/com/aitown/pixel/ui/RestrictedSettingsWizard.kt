package com.aitown.pixel.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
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

    /*
     * No scroll modifier here, and no fillMaxSize.
     *
     * The permission tab wraps this wizard in a Column(Modifier.verticalScroll), and a
     * nested verticalScroll inside it is measured with an infinite max height — Compose
     * throws 'Vertically scrollable component was measured with an infinity maximum
     * height constraints' and the tab crashed on open. The parent already scrolls, so
     * this follows it.
     */
    Column(
        modifier = Modifier.fillMaxWidth().padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("权限与保活向导（5 步）", color = Color.White, style = MaterialTheme.typography.titleMedium)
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

        /*
         * The two steps that matter on a Chinese ROM.
         *
         * Restricted settings is a Google-protected permission; on MIUI, ColorOS,
         * OriginOS and EMUI the uploader usually dies for a different reason — the vendor
         * auto-start switch is off, or the battery policy sleeps the app within minutes.
         * Both are outside the Android permission model, so neither shows up anywhere else.
         */
        val rom = remember { RomFamily.detect() }
        stepCard(
            index = 4,
            title = "允许自启动（" + rom.label + "）",
            body = when (rom) {
                RomFamily.MIUI -> "手机管家 → 应用管理 → 权限 → 自启动 → 打开 AI Town Pixel"
                RomFamily.COLOR_OS -> "手机管家 → 权限隐私 → 自启动管理 → 允许 AI Town Pixel"
                RomFamily.ORIGIN_OS -> "i管家 → 应用管理 → 权限管理 → 自启动 → 允许 AI Town Pixel"
                RomFamily.EMUI -> "手机管家 → 应用启动管理 → AI Town Pixel → 手动管理（三项全开）"
                RomFamily.ONE_UI -> "设置 → 电池 → 后台使用限制 → 从「休眠应用」中移除 AI Town Pixel"
                RomFamily.OTHER -> "在系统设置里找到「自启动 / 后台启动」并把 AI Town Pixel 设为允许"
            },
            done = false,
        ) {
            OutlinedButton(
                onClick = { openVendorSettings(context, rom, VendorPage.AUTOSTART) },
                modifier = Modifier.fillMaxWidth(),
            ) { Text("打开自启动页") }
        }

        stepCard(
            index = 5,
            title = "电池策略设为「不限制」",
            body = "把 AI Town Pixel 的省电策略改为「无限制 / 不优化」，否则服务会被系统在几分钟内休眠。",
            done = false,
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = { openVendorSettings(context, rom, VendorPage.BATTERY) },
                    modifier = Modifier.weight(1f),
                ) { Text("打开电池页") }
                OutlinedButton(
                    onClick = {
                        // The AOSP dialog: one intent, honoured on every ROM that keeps it.
                        runCatching {
                            context.startActivity(
                                Intent(
                                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                    Uri.parse("package:" + context.packageName),
                                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                            )
                        }
                    },
                    modifier = Modifier.weight(1f),
                ) { Text("忽略电池优化") }
            }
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
 * The ROM families whose power management kills a background service.
 *
 * Detected by build fingerprint rather than by a permission: the settings page differs per
 * vendor and there is no API that tells the app which one it is on.
 */
private enum class RomFamily(val label: String) {
    MIUI("小米 / Redmi（MIUI、HyperOS）"),
    COLOR_OS("OPPO / 一加 / realme（ColorOS）"),
    ORIGIN_OS("vivo / iQOO（OriginOS）"),
    EMUI("华为 / 荣耀（EMUI、MagicOS）"),
    ONE_UI("三星（One UI）"),
    OTHER("其他"),
    ;

    companion object {
        fun detect(): RomFamily {
            val brand = (android.os.Build.BRAND + " " + android.os.Build.MANUFACTURER).lowercase()
            val fingerprint = android.os.Build.DISPLAY.lowercase()
            return when {
                brand.contains("xiaomi") || brand.contains("redmi") || fingerprint.contains("miui") -> MIUI
                brand.contains("oppo") || brand.contains("oneplus") || brand.contains("realme") -> COLOR_OS
                brand.contains("vivo") || brand.contains("iqoo") -> ORIGIN_OS
                brand.contains("huawei") || brand.contains("honor") -> EMUI
                brand.contains("samsung") -> ONE_UI
                else -> OTHER
            }
        }
    }
}

/**
 * Opens the vendor's auto-start page, or the app detail page when the vendor page is gone.
 *
 * Every one of these component names is an internal detail that a ROM update can rename or
 * remove, so a failure is expected rather than exceptional: the fallback is the app detail
 * page, which always exists, and the step text names the path to walk by hand.
 */
private fun openVendorSettings(context: Context, family: RomFamily, which: VendorPage): Boolean {
    val candidates: List<Intent> = when (family) {
        RomFamily.MIUI -> when (which) {
            VendorPage.AUTOSTART -> listOf(
                Intent().setComponent(
                    android.content.ComponentName(
                        "com.miui.securitycenter",
                        "com.miui.permcenter.autostart.AutoStartManagementActivity",
                    ),
                ),
            )
            VendorPage.BATTERY -> listOf(
                Intent("miui.intent.action.APP_PERM_EDITOR").setComponent(
                    android.content.ComponentName(
                        "com.miui.securitycenter",
                        "com.miui.permcenter.permissions.PermissionsEditorActivity",
                    ),
                ).putExtra("extra_pkgname", context.packageName),
            )
        }
        RomFamily.COLOR_OS -> when (which) {
            VendorPage.AUTOSTART -> listOf(
                Intent().setComponent(
                    android.content.ComponentName(
                        "com.coloros.safecenter",
                        "com.coloros.safecenter.permission.startup.StartupAppListActivity",
                    ),
                ),
                Intent().setComponent(
                    android.content.ComponentName(
                        "com.oplus.safecenter",
                        "com.oplus.safecenter.startupapp.StartupAppListActivity",
                    ),
                ),
            )
            VendorPage.BATTERY -> listOf(
                Intent().setComponent(
                    android.content.ComponentName(
                        "com.coloros.oppoguardelf",
                        "com.coloros.powermanager.fuelgaue.PowerUsageModelActivity",
                    ),
                ),
            )
        }
        RomFamily.ORIGIN_OS -> when (which) {
            VendorPage.AUTOSTART -> listOf(
                Intent().setComponent(
                    android.content.ComponentName(
                        "com.vivo.permissionmanager",
                        "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
                    ),
                ),
            )
            VendorPage.BATTERY -> listOf(
                Intent().setComponent(
                    android.content.ComponentName(
                        "com.iqoo.secure",
                        "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity",
                    ),
                ),
            )
        }
        RomFamily.EMUI -> when (which) {
            VendorPage.AUTOSTART -> listOf(
                Intent().setComponent(
                    android.content.ComponentName(
                        "com.huawei.systemmanager",
                        "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
                    ),
                ),
            )
            VendorPage.BATTERY -> listOf(
                Intent().setComponent(
                    android.content.ComponentName(
                        "com.huawei.systemmanager",
                        "com.huawei.systemmanager.optimize.process.ProtectActivity",
                    ),
                ),
            )
        }
        RomFamily.ONE_UI -> when (which) {
            VendorPage.AUTOSTART -> listOf(
                Intent().setComponent(
                    android.content.ComponentName(
                        "com.samsung.android.lool",
                        "com.samsung.android.sm.ui.battery.BatteryActivity",
                    ),
                ),
            )
            VendorPage.BATTERY -> listOf(
                Intent().setComponent(
                    android.content.ComponentName(
                        "com.samsung.android.lool",
                        "com.samsung.android.sm.ui.battery.BatteryActivity",
                    ),
                ),
            )
        }
        RomFamily.OTHER -> emptyList()
    }

    for (intent in candidates) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (runCatching { context.startActivity(intent) }.isSuccess) return true
    }
    return runCatching {
        context.startActivity(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.fromParts("package", context.packageName, null)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
    }.isSuccess
}

/** Which vendor page a step wants. */
private enum class VendorPage { AUTOSTART, BATTERY }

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
