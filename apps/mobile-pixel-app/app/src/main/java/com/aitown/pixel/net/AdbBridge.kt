package com.aitown.pixel.net

import android.content.Context
import java.io.File

/**
 * Wireless ADB pairing and control, from the phone itself.
 *
 * The wizard told the operator to run `adb shell appops …` on a laptop. That is a
 * real option, and it is the wrong one when the phone is the only device at hand
 * and it is already in wireless-debug mode. Android's own `adb` binary is present
 * on developer-enabled builds at `/system/bin/adb`; when it is there, `adb pair`
 * turns the two numbers the OS displays into a paired transport without a
 * computer.
 *
 * Honest limits, checked rather than assumed:
 *   * the binary may be absent (production builds strip it) — `isAvailable` says
 *     so, and the wizard shows the laptop command instead;
 *   * `adb pair` writes to the user's debug keystore, which needs no root but
 *     does need the device to trust this shell — a failure is reported verbatim
 *     so the operator sees "unauthorized" rather than a spinner.
 */
object AdbBridge {

    private val candidates = listOf("/system/bin/adb", "/system/xbin/adb", "/vendor/bin/adb")

    /** True when this device ships an `adb` this app can execute. */
    val isAvailable: Boolean by lazy {
        candidates.any { path -> File(path).canExecute() }
    }

    private fun binary(): String? = candidates.firstOrNull { File(it).canExecute() }

    /**
     * Runs `adb pair <host>:<port> <code>`.
     *
     * The host is always the phone's own loopback: the pairing socket Android
     * opens for itself listens on 127.0.0.1, so there is no address to type.
     * Returns a human-readable outcome — never throws, because this runs on a
     * background thread whose exception would crash the app.
     */
    fun pair(context: Context, port: Int, code: String): String {
        val bin = binary() ?: return "本机没有 adb 可执行文件，请改用电脑执行第 2 步命令"
        if (port !in 1024..65535) return "端口不合法"
        if (code.length != 6 || !code.all { it.isDigit() }) return "配对码应为 6 位数字"

        return runCatching {
            val process = ProcessBuilder(bin, "pair", "127.0.0.1:$port", code)
                .redirectErrorStream(true)
                .start()
            // `adb pair` waits for the device's answer; a bounded read keeps a
            // silent daemon from hanging the UI thread's backing worker forever.
            val finished = process.waitFor(20, java.util.concurrent.TimeUnit.SECONDS)
            val output = process.inputStream.bufferedReader().use { it.readText() }.trim()
            if (!finished) {
                process.destroyForcibly()
                "配对超时：确认无线调试处于「使用配对码配对」界面"
            } else if (process.exitValue() == 0) {
                "配对成功" + if (output.isNotEmpty()) "：${output.takeLast(120)}" else ""
            } else {
                "配对失败（exit ${process.exitValue()}）：${output.takeLast(200)}"
            }
        }.getOrElse { err ->
            "执行 adb 失败：${err.message ?: err::class.java.simpleName}"
        }
    }

    /**
     * Runs one shell command through `adb shell`, for the appops step.
     *
     * Separated from [pair] because they answer different questions: pairing
     * establishes transport, this uses it. Only used when the operator picked
     * the on-phone path; the laptop path needs neither.
     */
    fun shell(context: Context, command: String): String {
        val bin = binary() ?: return "本机没有 adb 可执行文件"
        return runCatching {
            val process = ProcessBuilder(bin, "-s", "127.0.0.1:5555", "shell", command)
                .redirectErrorStream(true)
                .start()
            val finished = process.waitFor(15, java.util.concurrent.TimeUnit.SECONDS)
            val output = process.inputStream.bufferedReader().use { it.readText() }.trim()
            if (!finished) {
                process.destroyForcibly()
                "命令超时"
            } else {
                "exit ${process.exitValue()}：${output.takeLast(200)}"
            }
        }.getOrElse { "执行失败：${it.message}" }
    }
}
