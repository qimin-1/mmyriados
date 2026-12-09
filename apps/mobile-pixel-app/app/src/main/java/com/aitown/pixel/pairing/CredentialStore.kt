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

    /**
     * Opens the credential store, preferring the encrypted one.
     *
     * A device can legitimately hold both: an older build wrote the plaintext
     * fallback, and a later one successfully created the encrypted store. That
     * encrypted store starts empty, so reading only it reports "not paired"
     * while a perfectly good credential sits in the fallback file — and nothing
     * in the UI distinguishes the two. When the encrypted store is empty and the
     * fallback holds values, the fallback is adopted and then erased.
     */
    private fun open(context: Context): SharedPreferences {
        val encrypted = runCatching {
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
        }.getOrNull()

        val plaintext = context.getSharedPreferences("town_credentials", Context.MODE_PRIVATE)

        // No keystore on this ROM: the app-private file is the whole store.
        if (encrypted == null) return plaintext

        if (encrypted.getString("credential", null).isNullOrBlank()) {
            val legacy = plaintext.getString("credential", null)
            if (!legacy.isNullOrBlank()) {
                encrypted.edit()
                    .putString("server_url", plaintext.getString("server_url", null))
                    .putString("device_id", plaintext.getString("device_id", null))
                    .putString("client_secret", plaintext.getString("client_secret", null))
                    .putString("credential", legacy)
                    .apply()
                plaintext.edit().clear().apply()
            }
        }

        return encrypted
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
