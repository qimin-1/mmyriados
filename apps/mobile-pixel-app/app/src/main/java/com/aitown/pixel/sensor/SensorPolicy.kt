package com.aitown.pixel.sensor

import java.security.MessageDigest

/**
 * Pure functions shared by the sensors and the uploader.
 *
 * Kept free of Android types so they can be unit-tested on the JVM without a
 * device, and so the id scheme has exactly one definition.
 */
object SensorPolicy {

    /** Longest text accepted into the queue; anything longer is truncated. */
    const val MAX_TEXT = 4000

    /** Longest sender string accepted. */
    const val MAX_SENDER = 200

    /**
     * Derives the id the server deduplicates on.
     *
     * Content-derivation (not a random id) is what makes a re-delivered SMS a
     * no-op on both sides: the same message at the same instant hashes the same.
     */
    fun toIdempotencyId(category: String, sender: String, text: String, occurredAt: Long): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val payload = listOf(category, sender, text, occurredAt.toString()).joinToString("\u0000")
        val bytes = digest.digest(payload.toByteArray(Charsets.UTF_8))
        return bytes.joinToString(separator = "") { byte -> "%02x".format(byte) }
    }

    /** Clamps a message before it enters the queue. */
    fun clamp(text: String, sender: String): Pair<String, String> {
        val safeText = if (text.length > MAX_TEXT) text.substring(0, MAX_TEXT) else text
        val safeSender = if (sender.length > MAX_SENDER) sender.substring(0, MAX_SENDER) else sender
        return safeText to safeSender
    }

    /** True when a text is worth queueing at all. */
    fun isWorthQueueing(text: String): Boolean {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return false
        // A single control character or a lone whitespace run is not a message.
        return trimmed.any { it.isLetterOrDigit() }
    }
}
