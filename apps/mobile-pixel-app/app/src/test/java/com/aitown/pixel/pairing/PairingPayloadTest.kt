package com.aitown.pixel.pairing

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The pairing payload parser: the one place a scanned string becomes a server
 * address and a code.
 *
 * Worth testing directly because a wrong answer here sends a device secret to a
 * host the operator never chose — the most expensive kind of mistake this app
 * can make.
 */
class PairingPayloadTest {

    @Test
    fun `reads the payload the console renders`() {
        // 192.0.2.0/24 is the RFC 5737 documentation range, so no real host is named.
        val result = parsePairingPayload("http://192.0.2.10:18700/pair?code=4FB5A453&device=HOME_ASSISTANT")
        assertTrue(result is ScanResult.Payload)
        val payload = result as ScanResult.Payload
        assertEquals("http://192.0.2.10:18700", payload.serverUrl)
        assertEquals("4FB5A453", payload.pairingCode)
    }

    @Test
    fun `keeps https and a real host`() {
        val result = parsePairingPayload("https://town.example.com/pair?code=ABCD1234")
        assertTrue(result is ScanResult.Payload)
        assertEquals("https://town.example.com", (result as ScanResult.Payload).serverUrl)
    }

    @Test
    fun `refuses a non-http scheme instead of guessing`() {
        val result = parsePairingPayload("ftp://192.0.2.10/pair?code=ABCD1234")
        assertTrue(result is ScanResult.Failed)
        assertTrue((result as ScanResult.Failed).reason.contains("http"))
    }

    @Test
    fun `refuses a payload with no code`() {
        val result = parsePairingPayload("http://192.0.2.10:18700/pair?device=ANDROID_PIXEL_APP")
        assertTrue(result is ScanResult.Failed)
    }

    @Test
    fun `refuses a bare code because the address is unknown`() {
        val result = parsePairingPayload("ABCD1234")
        assertTrue(result is ScanResult.Failed)
        assertTrue((result as ScanResult.Failed).reason.contains("服务器地址"))
    }

    @Test
    fun `refuses empty input`() {
        assertTrue(parsePairingPayload("   ") is ScanResult.Failed)
    }
}
