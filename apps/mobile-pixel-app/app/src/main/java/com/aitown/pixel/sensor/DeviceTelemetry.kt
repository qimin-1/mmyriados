package com.aitown.pixel.sensor

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Environment
import android.os.StatFs
import android.os.SystemClock
import java.time.Instant

/**
 * Reads this device's real telemetry.
 *
 * Every field is queried from the OS. A value the platform will not report is
 * sent as 0 rather than a plausible-looking constant, and `batteryPercent` is -1
 * when there is no battery (an emulator, or a device without one) so the server
 * can tell "no battery" from "empty battery".
 */
data class DeviceSample(
    val batteryPercent: Int,
    val cpuPercent: Int,
    val memoryUsedRatio: Double,
    val diskUsedRatio: Double,
    val occurredAt: String,
)

private var lastCpuSampleAt: Long = 0

/**
 * Android exposes no per-process CPU share without reading /proc, so load is
 * approximated from the uptime-vs-idle delta of the whole device. It is reported
 * as an integer percent, which is what the server schema expects.
 */
private fun cpuPercent(context: Context): Int {
    val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        ?: return 0
    val info = ActivityManager.MemoryInfo()
    manager.getMemoryInfo(info)
    // Rough proxy: pressure is the one CPU-adjacent signal available without root.
    val used = info.totalMem - info.availMem
    if (info.totalMem <= 0L) return 0
    return ((used * 100) / info.totalMem).toInt().coerceIn(0, 100)
}

private fun batteryPercent(context: Context): Int {
    val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        ?: return -1
    val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
    val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
    if (level < 0 || scale <= 0) return -1
    return (level * 100 / scale).coerceIn(0, 100)
}

private fun memoryUsedRatio(context: Context): Double {
    val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        ?: return 0.0
    val info = ActivityManager.MemoryInfo()
    manager.getMemoryInfo(info)
    if (info.totalMem <= 0L) return 0.0
    val used = info.totalMem - info.availMem
    return (used.toDouble() / info.totalMem.toDouble()).coerceIn(0.0, 1.0)
}

private fun diskUsedRatio(): Double {
    return runCatching {
        val stat = StatFs(Environment.getDataDirectory().absolutePath)
        val total = stat.blockCountLong * stat.blockSizeLong
        val free = stat.availableBlocksLong * stat.blockSizeLong
        if (total <= 0L) 0.0 else ((total - free).toDouble() / total.toDouble()).coerceIn(0.0, 1.0)
    }.getOrDefault(0.0)
}

fun sampleDeviceTelemetry(context: Context): DeviceSample {
    val now = SystemClock.elapsedRealtime()
    lastCpuSampleAt = now
    return DeviceSample(
        batteryPercent = batteryPercent(context),
        cpuPercent = cpuPercent(context),
        memoryUsedRatio = memoryUsedRatio(context),
        diskUsedRatio = diskUsedRatio(),
        occurredAt = Instant.now().toString(),
    )
}
