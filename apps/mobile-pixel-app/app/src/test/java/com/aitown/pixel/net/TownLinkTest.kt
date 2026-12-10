package com.aitown.pixel.net

import com.aitown.pixel.protocol.Envelope
import com.aitown.pixel.protocol.TownJson
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The two halves of the phone's town link that a unit test can reach:
 * the request body it builds, and the frames it accepts.
 *
 * Both used to be wrong in ways nothing caught. The body named `chatMode` while the
 * server reads `mode`, so every directive was silently handled as a read-only side
 * conversation. And the frame dispatch knew only four types, so a new zone, an orb,
 * a bridge and the telemetry stream were all dropped on the floor — a phone showed a
 * static picture of a moving town.
 */
class TownLinkTest {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    @Test
    fun `directive body names the field the server reads`() {
        val body = DirectiveBody(content = "hello", mode = ChatMode.DIRECTIVE.name)
        val encoded = json.encodeToString(DirectiveBody.serializer(), body)
        assertTrue("body must carry 'mode'", encoded.contains("\"mode\":\"DIRECTIVE\""))
        assertFalse("body must not carry the old spelling", encoded.contains("chatMode"))
    }

    @Test
    fun `a side conversation is expressible without inventing a third mode`() {
        val body = DirectiveBody(content = "status?", mode = ChatMode.SIDEBAND.name)
        assertTrue(json.encodeToString(DirectiveBody.serializer(), body).contains("SIDEBAND"))
        assertEquals(2, ChatMode.values().size)
    }

    @Test
    fun `the pulse rates are the two the console offers`() {
        assertEquals(500L, TownClient.PulseRate.MOBILE.millis)
        assertEquals(150L, TownClient.PulseRate.DRAWER.millis)
    }

    /**
     * Frames are dispatched by the same router the device runs, so these
     * assertions cover the real mapping rather than a copy of it.
     */
    private fun dispatch(type: String, payload: String): TownClient.State? =
        TownFrameRouter.route(
            json.decodeFromString(Envelope.serializer(), """{"type":"$type","payload":$payload}"""),
        )

    @Test
    fun `a new zone arrives with the row the canvas draws`() {
        val state = dispatch(
            "ZONE_REGISTERED",
            """{"zoneId":"zone-ext-1","displayName":"Test","zone":{"zone_id":"zone-ext-1",
               "display_name":"Test","category":"DEV_TOOL","adapter_type":"LOCAL_CLI_PTY",
               "grid_x":3,"grid_z":-4}}""",
        )
        assertTrue(state is TownClient.State.ZoneRegistered)
        val registered = state as TownClient.State.ZoneRegistered
        assertEquals("zone-ext-1", registered.zoneId)
        assertEquals(3, registered.zone?.gridX)
    }

    @Test
    fun `an orb keeps both ends so the canvas can draw a real route`() {
        val state = dispatch(
            "ENERGY_ORB_FIRED",
            """{"orbType":"INSPECTION","fromZoneId":"zone.citadel","toZoneId":"zone.depot"}""",
        )
        assertTrue(state is TownClient.State.OrbFired)
        val orb = state as TownClient.State.OrbFired
        assertEquals("zone.citadel", orb.fromZoneId)
        assertEquals("zone.depot", orb.toZoneId)
    }

    @Test
    fun `a bridge distinguishes connecting from connected`() {
        val connecting = dispatch(
            "SESSION_CONNECTING",
            """{"agentId":"worker-1","fromZoneId":"zone.citadel","toZoneId":"zone.library"}""",
        )
        val connected = dispatch(
            "SESSION_CONNECTED",
            """{"agentId":"worker-1","fromZoneId":"zone.citadel","toZoneId":"zone.library"}""",
        )
        assertEquals(false, (connecting as TownClient.State.SessionChanged).connected)
        assertEquals(true, (connected as TownClient.State.SessionChanged).connected)
    }

    @Test
    fun `a screen handoff is its own frame, not an approval`() {
        val state = dispatch(
            "HUMAN_SCREEN_ASSIST",
            """{"taskId":"t-1","zoneId":"zone.perception","reason":"captcha"}""",
        )
        assertTrue(state is TownClient.State.HumanScreenAssist)
        assertEquals("captcha", (state as TownClient.State.HumanScreenAssist).reason)
    }

    @Test
    fun `telemetry becomes one readable line per frame`() {
        val matrix = dispatch(
            "MATRIX_STREAM_BATCH",
            """{"lines":[{"text":"executor -> model"}]}""",
        )
        assertEquals("executor -> model", (matrix as TownClient.State.CyberPulse).text)

        val traffic = dispatch("CIRCUIT_TRAFFIC", """{"roads":[{"roadKey":"vault->endpoint"}]}""")
        assertEquals("vault->endpoint", (traffic as TownClient.State.CyberPulse).text)
    }

    @Test
    fun `a frame with nothing to show is dropped rather than rendered empty`() {
        assertEquals(null, dispatch("ZONE_REGISTERED", """{}"""))
        assertEquals(null, dispatch("ENERGY_ORB_FIRED", """{"fromZoneId":"a"}"""))
        assertEquals(null, dispatch("MATRIX_STREAM_BATCH", """{"lines":[]}"""))
        assertEquals(null, dispatch("SOMETHING_NEW", """{"a":1}"""))
    }

    @Test
    fun `history decodes the columns the route returns`() {
        val text = """{"agentId":"worker-1","hasMore":false,"nextBeforeSeq":3,"messages":[
            {"message_seq":3,"sender_type":"OWNER","chat_mode":"DIRECTIVE","content":"do it",
             "created_at":"2026-12-10T12:00:00Z"}]}"""
        val decoded = json.decodeFromString(ChatHistoryResponse.serializer(), text)
        assertEquals(1, decoded.messages.size)
        assertNotNull(decoded.messages[0])
        assertEquals("OWNER", decoded.messages[0].senderType)
        assertEquals("do it", decoded.messages[0].content)
    }
}
