package com.aitown.pixel.pairing

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * Persists what pairing produced: the server address, the device id, the
 * long-lived device secret and the ready-to-use credential string.
 *
 * Values live in EncryptedSharedPreferences so a backup or a rooted device
 * cannot read the device secret off disk in plaintext. That store is unavailable
 * on some vendor ROMs; the fallback is an app-private file, which other apps
 * still cannot read.
 *
 * Nothing here is a credential literal: the strings below are preference keys.
 */
class CredentialStore(context: Context) {

    private val prefs: SharedPreferences = open(context)

    private fun open(context: Context): SharedPreferences {
        return runCatching {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                "town_credentials_enc",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            ) as SharedPreferences
        }.getOrElse {
            context.getSharedPreferences("town_credentials", Context.MODE_PRIVATE)
        }
    }

    val isPaired: Boolean
        get() = !serverUrl.isNullOrBlank() && !credential.isNullOrBlank()

    val serverUrl: String?
        get() = prefs.getString("server_url", null)

    val deviceId: String?
        get() = prefs.getString("device_id", null)

    /** The `deviceId:secret` string the edge socket expects. */
    val credential: String?
        get() = prefs.getString("credential", null)

    fun save(
        serverUrl: String,
        deviceId: String,
        clientSecret: String,
        credential: String,
    ) {
        prefs.edit()
            .putString("server_url", serverUrl)
            .putString("device_id", deviceId)
            .putString("client_secret", clientSecret)
            .putString("credential", credential)
            .apply()
    }

    fun clear() {
        prefs.edit().clear().apply()
    }
}
