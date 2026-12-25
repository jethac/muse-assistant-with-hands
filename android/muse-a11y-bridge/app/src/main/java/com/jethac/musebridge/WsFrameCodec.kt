package com.jethac.musebridge

import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64

/**
 * Pure-JVM RFC 6455 WebSocket handshake and frame codec (zero external dependencies).
 */
object WsFrameCodec {
    const val MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

    const val OPCODE_CONTINUATION = 0x0
    const val OPCODE_TEXT = 0x1
    const val OPCODE_BINARY = 0x2
    const val OPCODE_CLOSE = 0x8
    const val OPCODE_PING = 0x9
    const val OPCODE_PONG = 0xA

    const val CLOSE_NORMAL = 1000
    const val CLOSE_PROTOCOL_ERROR = 1002
    const val CLOSE_UNSUPPORTED_DATA = 1003
    const val CLOSE_MESSAGE_TOO_BIG = 1009

    const val DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024
    private const val MAX_HEADER_BYTES = 16 * 1024

    data class UpgradeRequest(
        val path: String,
        val webSocketKey: String,
        val headers: Map<String, String>,
    )

    class WsFrame(
        val fin: Boolean,
        val opcode: Int,
        val masked: Boolean,
        val payload: ByteArray,
    ) {
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is WsFrame) return false
            return fin == other.fin &&
                opcode == other.opcode &&
                masked == other.masked &&
                payload.contentEquals(other.payload)
        }

        override fun hashCode(): Int {
            var result = fin.hashCode()
            result = 31 * result + opcode
            result = 31 * result + masked.hashCode()
            result = 31 * result + payload.contentHashCode()
            return result
        }
    }

    /**
     * Computes the RFC 6455 `Sec-WebSocket-Accept` header value for a client key.
     */
    fun computeAcceptKey(clientKey: String): String {
        val digest = MessageDigest.getInstance("SHA-1")
        val input = (clientKey.trim() + MAGIC_GUID).toByteArray(StandardCharsets.US_ASCII)
        val hash = digest.digest(input)
        return Base64.getEncoder().encodeToString(hash)
    }

    /**
     * Reads and validates an HTTP/1.1 WebSocket Upgrade request from [input].
     * Returns `null` if the stream ends before any bytes are read.
     */
    fun parseUpgradeRequest(input: InputStream): UpgradeRequest? {
        val headerBytes = ByteArrayOutputStream()
        var state = 0 // tracks \r\n\r\n terminator
        while (true) {
            val b = input.read()
            if (b == -1) {
                if (headerBytes.size() == 0) return null
                throw IOException("Unexpected EOF while reading HTTP upgrade headers")
            }
            headerBytes.write(b)
            if (headerBytes.size() > MAX_HEADER_BYTES) {
                throw IOException("HTTP upgrade header exceeded $MAX_HEADER_BYTES bytes")
            }
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> 4
                b == '\r'.code -> 1
                else -> 0
            }
            if (state == 4) break
        }

        val raw = headerBytes.toString(StandardCharsets.US_ASCII.name())
        val lines = raw.split("\r\n").filter { it.isNotEmpty() }
        if (lines.isEmpty()) {
            throw IOException("Empty HTTP upgrade request")
        }

        val requestParts = lines[0].split(" ")
        if (requestParts.size < 3 || !requestParts[0].equals("GET", ignoreCase = true)) {
            throw IOException("Invalid WebSocket HTTP request line: ${lines[0]}")
        }
        val path = requestParts[1]

        val headers = LinkedHashMap<String, String>()
        for (i in 1 until lines.size) {
            val idx = lines[i].indexOf(':')
            if (idx <= 0) continue
            val name = lines[i].substring(0, idx).trim().lowercase()
            val value = lines[i].substring(idx + 1).trim()
            headers[name] = if (headers.containsKey(name)) "${headers[name]}, $value" else value
        }

        val upgrade = headers["upgrade"] ?: ""
        val connection = headers["connection"] ?: ""
        val wsKey = headers["sec-websocket-key"] ?: ""
        val wsVersion = headers["sec-websocket-version"] ?: ""

        if (!upgrade.equals("websocket", ignoreCase = true)) {
            throw IOException("Missing or invalid Upgrade header: '$upgrade'")
        }
        if (!connection.lowercase().split(",").map { it.trim() }.contains("upgrade")) {
            throw IOException("Missing 'upgrade' token in Connection header: '$connection'")
        }
        if (wsKey.isBlank()) {
            throw IOException("Missing Sec-WebSocket-Key header")
        }
        if (wsVersion.isNotEmpty() && wsVersion != "13") {
            throw IOException("Unsupported Sec-WebSocket-Version: '$wsVersion'")
        }

        return UpgradeRequest(path = path, webSocketKey = wsKey, headers = headers)
    }

    /**
     * Builds the HTTP 101 Switching Protocols response bytes.
     */
    fun buildUpgradeResponse(acceptKey: String): ByteArray {
        val response = buildString {
            append("HTTP/1.1 101 Switching Protocols\r\n")
            append("Upgrade: websocket\r\n")
            append("Connection: Upgrade\r\n")
            append("Sec-WebSocket-Accept: ")
            append(acceptKey)
            append("\r\n\r\n")
        }
        return response.toByteArray(StandardCharsets.US_ASCII)
    }

    /**
     * Encodes an RFC 6455 frame. Pass a 4-byte [maskingKey] to emit a masked frame
     * (used by clients and tests); servers pass `null`.
     */
    fun encodeFrame(
        opcode: Int,
        payload: ByteArray,
        fin: Boolean = true,
        maskingKey: ByteArray? = null,
    ): ByteArray {
        require(opcode in 0..0xF) { "Invalid WebSocket opcode: $opcode" }
        require(maskingKey == null || maskingKey.size == 4) {
            "Masking key must be exactly 4 bytes"
        }

        val length = payload.size
        val headerSize = 2 + when {
            length <= 125 -> 0
            length <= 0xFFFF -> 2
            else -> 8
        } + if (maskingKey != null) 4 else 0

        val out = ByteArray(headerSize + length)
        var pos = 0

        out[pos++] = ((if (fin) 0x80 else 0x00) or opcode).toByte()

        val maskBit = if (maskingKey != null) 0x80 else 0x00
        when {
            length <= 125 -> {
                out[pos++] = (maskBit or length).toByte()
            }
            length <= 0xFFFF -> {
                out[pos++] = (maskBit or 126).toByte()
                out[pos++] = ((length ushr 8) and 0xFF).toByte()
                out[pos++] = (length and 0xFF).toByte()
            }
            else -> {
                out[pos++] = (maskBit or 127).toByte()
                val longLen = length.toLong()
                for (shift in 56 downTo 0 step 8) {
                    out[pos++] = ((longLen ushr shift) and 0xFFL).toByte()
                }
            }
        }

        if (maskingKey != null) {
            System.arraycopy(maskingKey, 0, out, pos, 4)
            pos += 4
            for (i in 0 until length) {
                out[pos + i] = (payload[i].toInt() xor maskingKey[i and 3].toInt()).toByte()
            }
        } else {
            System.arraycopy(payload, 0, out, pos, length)
        }

        return out
    }

    fun encodeTextFrame(text: String, maskingKey: ByteArray? = null): ByteArray =
        encodeFrame(OPCODE_TEXT, text.toByteArray(StandardCharsets.UTF_8), fin = true, maskingKey = maskingKey)

    fun encodePongFrame(payload: ByteArray): ByteArray =
        encodeFrame(OPCODE_PONG, payload, fin = true, maskingKey = null)

    fun encodeCloseFrame(code: Int = CLOSE_NORMAL, reason: String = ""): ByteArray {
        val reasonBytes = reason.toByteArray(StandardCharsets.UTF_8)
        val payload = ByteArray(2 + reasonBytes.size)
        payload[0] = ((code ushr 8) and 0xFF).toByte()
        payload[1] = (code and 0xFF).toByte()
        System.arraycopy(reasonBytes, 0, payload, 2, reasonBytes.size)
        return encodeFrame(OPCODE_CLOSE, payload, fin = true, maskingKey = null)
    }

    /**
     * Decodes a single RFC 6455 frame from [input].
     * Returns `null` on clean EOF before the first byte of a frame.
     */
    fun decodeFrame(
        input: InputStream,
        maxPayloadBytes: Int = DEFAULT_MAX_PAYLOAD_BYTES,
    ): WsFrame? {
        val b0 = input.read()
        if (b0 == -1) return null
        val b1 = input.read()
        if (b1 == -1) throw EOFException("Unexpected EOF reading WebSocket frame length byte")

        val rsv = b0 and 0x70
        if (rsv != 0) {
            throw IOException("Unsupported non-zero RSV bits: 0x${rsv.toString(16)}")
        }

        val fin = (b0 and 0x80) != 0
        val opcode = b0 and 0x0F
        val masked = (b1 and 0x80) != 0
        val lenIndicator = b1 and 0x7F

        val payloadLength: Long = when (lenIndicator) {
            in 0..125 -> lenIndicator.toLong()
            126 -> {
                val ext = readFully(input, 2)
                (((ext[0].toInt() and 0xFF) shl 8) or (ext[1].toInt() and 0xFF)).toLong()
            }
            127 -> {
                val ext = readFully(input, 8)
                var value = 0L
                for (i in 0 until 8) {
                    value = (value shl 8) or (ext[i].toLong() and 0xFFL)
                }
                if (value < 0L) {
                    throw IOException("Invalid 64-bit WebSocket payload length (MSB set)")
                }
                value
            }
            else -> throw IOException("Invalid payload length indicator: $lenIndicator")
        }

        if (payloadLength > maxPayloadBytes.toLong()) {
            throw IOException("WebSocket payload $payloadLength exceeds limit $maxPayloadBytes")
        }

        val maskKey = if (masked) readFully(input, 4) else null
        val payload = readFully(input, payloadLength.toInt())

        if (maskKey != null) {
            for (i in payload.indices) {
                payload[i] = (payload[i].toInt() xor maskKey[i and 3].toInt()).toByte()
            }
        }

        return WsFrame(
            fin = fin,
            opcode = opcode,
            masked = masked,
            payload = payload,
        )
    }

    private fun readFully(input: InputStream, count: Int): ByteArray {
        if (count == 0) return ByteArray(0)
        val buffer = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val read = input.read(buffer, offset, count - offset)
            if (read == -1) {
                throw EOFException("Unexpected EOF after reading $offset of $count bytes")
            }
            offset += read
        }
        return buffer
    }
}
