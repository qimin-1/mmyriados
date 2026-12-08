package com.aitown.pixel.ui

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.aitown.pixel.sensor.NotificationRelay

/**
 * Reads the real permission state and opens the real system page for each item.
 *
 * Nothing here is a hardcoded green light: every flag is queried from the OS at
 * the moment the panel is drawn, and the panel re-runs this on ON_RESUME so a
 * change made in Settings is reflected the moment the user comes back.
 */
enum class PermissionStatus { GRANTED, DENIED, UNSUPPORTED }

data class PermissionItem(
    val key: String,
    val label: String,
    val status: PermissionStatus,
    /** Opens the exact system page for this item. */
    val openSettings: (Context) -> Unit,
)

object PermissionInspector {

    /** SMS read access for the broadcast receiver. */
    fun smsStatus(context: Context): PermissionStatus {
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECEIVE_SMS) ==
            PackageManager.PERMISSION_GRANTED
        return if (granted) PermissionStatus.GRANTED else PermissionStatus.DENIED
    }

    /**
     * Whether this app's notification listener is enabled.
     *
     * `enabled_notification_listeners` is the authoritative OS list; guessing from
     * a stored flag would show a green light for a listener the user disabled.
     */
    fun notificationListenerStatus(context: Context): PermissionStatus {
        val flat = Settings.Secure.getString(
            context.contentResolver,
            "enabled_notification_listeners",
        ) ?: return PermissionStatus.DENIED
        val component = ComponentName(context, NotificationRelay::class.java)
        val enabled = flat.split(":").any { entry ->
            val parsed = ComponentName.unflattenFromString(entry)
            parsed != null && parsed.packageName == component.packageName
        }
        return if (enabled) PermissionStatus.GRANTED else PermissionStatus.DENIED
    }

    /** POST_NOTIFICATIONS only exists from Android 13; older versions are granted. */
    fun postNotificationsStatus(context: Context): PermissionStatus {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return PermissionStatus.GRANTED
        val granted = ContextCompat.checkSelfPermission(
            context,
            "android.permission.POST_NOTIFICATIONS",
        ) == PackageManager.PERMISSION_GRANTED
        return if (granted) PermissionStatus.GRANTED else PermissionStatus.DENIED
    }

    /** Whether the app is exempt from battery optimisation. */
    fun batteryStatus(context: Context): PermissionStatus {
        val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            ?: return PermissionStatus.UNSUPPORTED
        return if (power.isIgnoringBatteryOptimizations(context.packageName)) {
            PermissionStatus.GRANTED
        } else {
            PermissionStatus.DENIED
        }
    }

    /** Whether the notifications the app posts will actually be shown. */
    fun notificationsEnabled(context: Context): PermissionStatus {
        val manager = NotificationManagerCompat.from(context)
        return if (manager.areNotificationsEnabled()) {
            PermissionStatus.GRANTED
        } else {
            PermissionStatus.DENIED
        }
    }

    fun items(context: Context): List<PermissionItem> = listOf(
        PermissionItem(
            key = "sms",
            label = "接收短信",
            status = smsStatus(context),
            openSettings = { ctx ->
                val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.fromParts("package", ctx.packageName, null)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                ctx.startActivity(intent)
            },
        ),
        PermissionItem(
            key = "notification_listener",
            label = "通知使用权",
            status = notificationListenerStatus(context),
            openSettings = { ctx ->
                val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                ctx.startActivity(intent)
            },
        ),
        PermissionItem(
            key = "post_notifications",
            label = "发布通知",
            status = postNotificationsStatus(context),
            openSettings = { ctx ->
                val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                ctx.startActivity(intent)
            },
        ),
        PermissionItem(
            key = "notifications_on",
            label = "通知总开关",
            status = notificationsEnabled(context),
            openSettings = { ctx ->
                val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                ctx.startActivity(intent)
            },
        ),
        PermissionItem(
            key = "battery",
            label = "忽略电池优化",
            status = batteryStatus(context),
            openSettings = { ctx ->
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:" + ctx.packageName)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                ctx.startActivity(intent)
            },
        ),
    )

    /**
     * The adb command that unlocks "restricted settings" on Android 13–15.
     *
     * Returned as text so the panel can offer a copy button: the app itself
     * cannot grant this, and pretending otherwise would be a fake green light.
     */
    fun restrictedSettingsCommand(context: Context): String =
        "adb shell appops set " + context.packageName + " ACCESS_RESTRICTED_SETTINGS allow"

    /** True when the runtime permission can still be requested from the app. */
    fun canRequestSms(activity: Activity): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
            ContextCompat.checkSelfPermission(activity, Manifest.permission.RECEIVE_SMS) !=
            PackageManager.PERMISSION_GRANTED
}
