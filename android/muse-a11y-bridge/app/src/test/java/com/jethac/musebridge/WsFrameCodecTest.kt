package com.jethac.musebridge

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.EOFException
import java.io.IOException
import java.nio.charset.StandardCharsets

class WsFrameCodecTest {

    @Test
    fun computeAcceptKeyMatchesRfc6455Vector() {
        // Canonical test vector from RFC 6455 Section 1.3 / 4.2.2
        val clientKey = "dGhlIHNhbXBsZSBub25jZQ=="
        val expectedAccept = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        assertEquals(expectedAccept, WsFrameCodec.computeAcceptKey(clientKey))
    }

    @Test
    fun computeAcceptKeyTrimsWhitespace() {
        val accept = WsFrameCodec.computeAcceptKey("  dGhlIHNhbXBsZSBub25jZQ== \r\n")
        assertEquals("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", accept)
    }

    @Test
    fun parseUpgradeRequestAndBuildResponse() {
        val rawHttp = (
            "GET / HTTP/1.1\r\n" +
                "Host: 127.0.0.1:17420\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: keep-alive, Upgrade\r\n" +
                "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
                "Sec-WebSocket-Version: 13\r\n" +
                "\r\n"
            ).toByteArray(StandardCharsets.US_ASCII)

        val request = WsFrameCodec.parseUpgradeRequest(ByteArrayInputStream(rawHttp))
        assertNotNull(request)
        assertEquals("/", request!!.path)
        assertEquals("dGhlIHNhbXBsZSBub25jZQ==", request.webSocketKey)

        val response = String(
            WsFrameCodec.buildUpgradeResponse(WsFrameCodec.computeAcceptKey(request.webSocketKey)),
            StandardCharsets.US_ASCII,
        )
        assertTrue(response.startsWith("HTTP/1.1 101 Switching Protocols\r\n"))
        assertTrue(response.contains("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n"))
        assertTrue(response.endsWith("\r\n\r\n"))
    }

    @Test(expected = IOException::class)
    fun parseUpgradeRequestRejectsMissingKey() {
        val rawHttp = (
            "GET / HTTP/1.1\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: Upgrade\r\n" +
                "Sec-WebSocket-Version: 13\r\n\r\n"
            ).toByteArray(StandardCharsets.US_ASCII)
        WsFrameCodec.parseUpgradeRequest(ByteArrayInputStream(rawHttp))
    }

    @Test
    fun roundTripUnmaskedSmallTextFrame() {
        val text = """{"jsonrpc":"2.0","id":1,"method":"ping"}"""
        val encoded = WsFrameCodec.encodeTextFrame(text)
        val decoded = WsFrameCodec.decodeFrame(ByteArrayInputStream(encoded))
        assertNotNull(decoded)
        assertTrue(decoded!!.fin)
        assertFalse(decoded.masked)
        assertEquals(WsFrameCodec.OPCODE_TEXT, decoded.opcode)
        assertEquals(text, String(decoded.payload, StandardCharsets.UTF_8))
    }

    @Test
    fun roundTripMaskedSmallUtf8TextFrame() {
        val text = "Hello Muse 🚀 — 日本語 & <hands_call id=\"1\">"
        val mask = byteArrayOf(0x37.toByte(), 0xFA.toByte(), 0x21.toByte(), 0x3D.toByte())
        val encoded = WsFrameCodec.encodeTextFrame(text, maskingKey = mask)
        // Verify payload byte 0 is actually masked on the wire
        assertTrue((encoded[1].toInt() and 0x80) != 0)
        assertArrayEquals(mask, encoded.copyOfRange(2, 6))

        val decoded = WsFrameCodec.decodeFrame(ByteArrayInputStream(encoded))
        assertNotNull(decoded)
        assertTrue(decoded!!.fin)
        assertTrue(decoded.masked)
        assertEquals(WsFrameCodec.OPCODE_TEXT, decoded.opcode)
        assertEquals(text, String(decoded.payload, StandardCharsets.UTF_8))
    }

    @Test
    fun roundTripMedium16BitExtendedLengthFrame() {
        val payload = "A".repeat(1000).toByteArray(StandardCharsets.UTF_8)
        val mask = byteArrayOf(0x01, 0x02, 0x03, 0x04)

        val unmaskedBytes = WsFrameCodec.encodeFrame(WsFrameCodec.OPCODE_TEXT, payload)
        assertEquals(126, unmaskedBytes[1].toInt() and 0x7F)
        val unmaskedDecoded = WsFrameCodec.decodeFrame(ByteArrayInputStream(unmaskedBytes))!!
        assertArrayEquals(payload, unmaskedDecoded.payload)
        assertFalse(unmaskedDecoded.masked)

        val maskedBytes = WsFrameCodec.encodeFrame(WsFrameCodec.OPCODE_TEXT, payload, maskingKey = mask)
        assertEquals(126, maskedBytes[1].toInt() and 0x7F)
        assertTrue((maskedBytes[1].toInt() and 0x80) != 0)
        val maskedDecoded = WsFrameCodec.decodeFrame(ByteArrayInputStream(maskedBytes))!!
        assertArrayEquals(payload, maskedDecoded.payload)
        assertTrue(maskedDecoded.masked)
    }

    @Test
    fun roundTripLarge64BitExtendedLengthFrame() {
        val size = 70_000
        val payload = ByteArray(size) { (it * 31 and 0xFF).toByte() }
        val mask = byteArrayOf(0xAA.toByte(), 0x55.toByte(), 0xCC.toByte(), 0x33.toByte())

        val encoded = WsFrameCodec.encodeFrame(WsFrameCodec.OPCODE_TEXT, payload, maskingKey = mask)
        assertEquals(127, encoded[1].toInt() and 0x7F)
        val decoded = WsFrameCodec.decodeFrame(ByteArrayInputStream(encoded))!!
        assertTrue(decoded.masked)
        assertEquals(size, decoded.payload.size)
        assertArrayEquals(payload, decoded.payload)
    }

    @Test
    fun roundTripFragmentedFrameMetadata() {
        val part1 = "hello ".toByteArray(StandardCharsets.UTF_8)
        val part2 = "world".toByteArray(StandardCharsets.UTF_8)
        val mask = byteArrayOf(0x11, 0x22, 0x33, 0x44)

        val f1 = WsFrameCodec.encodeFrame(WsFrameCodec.OPCODE_TEXT, part1, fin = false, maskingKey = mask)
        val f2 = WsFrameCodec.encodeFrame(WsFrameCodec.OPCODE_CONTINUATION, part2, fin = true, maskingKey = mask)

        val stream = ByteArrayInputStream(f1 + f2)
        val d1 = WsFrameCodec.decodeFrame(stream)!!
        val d2 = WsFrameCodec.decodeFrame(stream)!!

        assertFalse(d1.fin)
        assertEquals(WsFrameCodec.OPCODE_TEXT, d1.opcode)
        assertTrue(d2.fin)
        assertEquals(WsFrameCodec.OPCODE_CONTINUATION, d2.opcode)
        assertEquals("hello world", String(d1.payload + d2.payload, StandardCharsets.UTF_8))
    }

    @Test
    fun encodePongAndCloseFrames() {
        val pingPayload = byteArrayOf(1, 2, 3, 4)
        val pongBytes = WsFrameCodec.encodePongFrame(pingPayload)
        val pong = WsFrameCodec.decodeFrame(ByteArrayInputStream(pongBytes))!!
        assertEquals(WsFrameCodec.OPCODE_PONG, pong.opcode)
        assertFalse(pong.masked)
        assertArrayEquals(pingPayload, pong.payload)

        val closeBytes = WsFrameCodec.encodeCloseFrame(WsFrameCodec.CLOSE_PROTOCOL_ERROR, "bad frame")
        val close = WsFrameCodec.decodeFrame(ByteArrayInputStream(closeBytes))!!
        assertEquals(WsFrameCodec.OPCODE_CLOSE, close.opcode)
        val code = ((close.payload[0].toInt() and 0xFF) shl 8) or (close.payload[1].toInt() and 0xFF)
        assertEquals(WsFrameCodec.CLOSE_PROTOCOL_ERROR, code)
        assertEquals("bad frame", String(close.payload, 2, close.payload.size - 2, StandardCharsets.UTF_8))
    }

    @Test
    fun decodeFrameReturnsNullOnCleanEof() {
        assertNull(WsFrameCodec.decodeFrame(ByteArrayInputStream(ByteArray(0))))
    }

    @Test(expected = EOFException::class)
    fun decodeFrameThrowsOnTruncatedPayload() {
        // Claims length 10, provides only 3 bytes
        val truncated = byteArrayOf(0x81.toByte(), 0x0A, 0x41, 0x42, 0x43)
        WsFrameCodec.decodeFrame(ByteArrayInputStream(truncated))
    }

    @Test(expected = IOException::class)
    fun decodeFrameRejectsOversizedPayload() {
        val encoded = WsFrameCodec.encodeFrame(WsFrameCodec.OPCODE_TEXT, ByteArray(100))
        WsFrameCodec.decodeFrame(ByteArrayInputStream(encoded), maxPayloadBytes = 50)
    }

    @Test(expected = IOException::class)
    fun decodeFrameRejectsNonZeroRsvBits() {
        val badHeader = byteArrayOf(0xC1.toByte(), 0x00) // RSV1 set
        WsFrameCodec.decodeFrame(ByteArrayInputStream(badHeader))
    }
}
