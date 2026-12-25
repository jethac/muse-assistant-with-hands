package com.jethac.musebridge

import android.util.Log
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.nio.charset.StandardCharsets
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Lightweight RFC 6455 WebSocket server bound strictly to `127.0.0.1:17420`.
 * Dispatches JSON-RPC 2.0 requests and pushes notifications to subscribed clients.
 */
class LocalWsServer(
    private val host: String = DEFAULT_HOST,
    private val port: Int = DEFAULT_PORT,
    private val handler: JsonRpcHandler,
) {
    fun interface JsonRpcHandler {
        fun handle(method: String, params: JSONObject?, client: ClientSession): JSONObject
    }

    class JsonRpcException(
        val code: Int,
        override val message: String,
        val data: Any? = null,
    ) : RuntimeException(message)

    class ClientSession internal constructor(
        val id: Int,
        private val socket: Socket,
        private val output: OutputStream,
    ) {
        private val writeLock = Any()
        private val closed = AtomicBoolean(false)

        fun isClosed(): Boolean = closed.get() || socket.isClosed

        fun sendText(text: String) {
            if (isClosed()) return
            val frame = WsFrameCodec.encodeTextFrame(text)
            writeRaw(frame)
        }

        internal fun sendPong(payload: ByteArray) {
            if (isClosed()) return
            writeRaw(WsFrameCodec.encodePongFrame(payload))
        }

        internal fun sendClose(code: Int, reason: String = "") {
            if (!closed.compareAndSet(false, true)) return
            try {
                writeRaw(WsFrameCodec.encodeCloseFrame(code, reason))
            } catch (_: IOException) {
                // Socket already gone.
            } finally {
                closeSocketQuietly()
            }
        }

        internal fun closeQuietly() {
            if (!closed.compareAndSet(false, true)) return
            closeSocketQuietly()
        }

        private fun writeRaw(bytes: ByteArray) {
            synchronized(writeLock) {
                output.write(bytes)
                output.flush()
            }
        }

        private fun closeSocketQuietly() {
            try {
                socket.close()
            } catch (_: IOException) {
                // Ignore close failures.
            }
        }
    }

    private val running = AtomicBoolean(false)
    private val clientIdCounter = AtomicInteger(1)
    private val clients = ConcurrentHashMap.newKeySet<ClientSession>()
    private val subscribedClients = ConcurrentHashMap.newKeySet<ClientSession>()
    private val broadcastExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "muse-ws-broadcast").apply { isDaemon = true }
    }

    @Volatile
    private var serverSocket: ServerSocket? = null

    @Volatile
    private var acceptThread: Thread? = null

    fun start() {
        if (!running.compareAndSet(false, true)) return
        val bindAddress = InetAddress.getByName(host)
        val socket = ServerSocket().apply {
            reuseAddress = true
            bind(InetSocketAddress(bindAddress, port))
        }
        serverSocket = socket

        val thread = Thread({ acceptLoop(socket) }, "muse-ws-accept").apply {
            isDaemon = true
        }
        acceptThread = thread
        thread.start()
        Log.i(TAG, "Listening on ws://$host:$port")
    }

    fun stop() {
        if (!running.compareAndSet(true, false)) return
        try {
            serverSocket?.close()
        } catch (_: IOException) {
            // Ignore close failures.
        }
        serverSocket = null

        val toClose = clients.toList()
        clients.clear()
        subscribedClients.clear()
        broadcastExecutor.execute {
            for (client in toClose) {
                client.sendClose(WsFrameCodec.CLOSE_NORMAL, "service stopping")
            }
        }
        broadcastExecutor.shutdown()
        acceptThread = null
        Log.i(TAG, "Stopped WebSocket server")
    }

    fun subscribe(client: ClientSession) {
        if (!client.isClosed()) {
            subscribedClients.add(client)
        }
    }

    fun unsubscribe(client: ClientSession) {
        subscribedClients.remove(client)
    }

    fun subscribedCount(): Int = subscribedClients.size

    fun broadcastNotification(method: String, params: JSONObject) {
        if (subscribedClients.isEmpty() || !running.get()) return
        val message = JSONObject()
            .put("jsonrpc", "2.0")
            .put("method", method)
            .put("params", params)
            .toString()

        try {
            broadcastExecutor.execute {
                for (client in subscribedClients) {
                    try {
                        client.sendText(message)
                    } catch (_: IOException) {
                        removeClient(client)
                    }
                }
            }
        } catch (_: Throwable) {
            // Executor shutting down.
        }
    }

    private fun acceptLoop(server: ServerSocket) {
        while (running.get() && !server.isClosed) {
            val socket = try {
                server.accept()
            } catch (e: SocketException) {
                if (running.get()) {
                    Log.w(TAG, "Accept socket exception: ${e.message}")
                }
                break
            } catch (t: Throwable) {
                Log.w(TAG, "Accept loop error: ${t.message}")
                break
            }

            try {
                socket.tcpNoDelay = true
            } catch (_: SocketException) {
                // Non-fatal.
            }

            val clientId = clientIdCounter.getAndIncrement()
            Thread({ handleClient(clientId, socket) }, "muse-ws-client-$clientId").apply {
                isDaemon = true
                start()
            }
        }
    }

    private fun handleClient(clientId: Int, socket: Socket) {
        var session: ClientSession? = null
        try {
            val input = socket.getInputStream().buffered()
            val output = socket.getOutputStream()

            val upgrade = WsFrameCodec.parseUpgradeRequest(input) ?: run {
                socket.close()
                return
            }

            val acceptKey = WsFrameCodec.computeAcceptKey(upgrade.webSocketKey)
            output.write(WsFrameCodec.buildUpgradeResponse(acceptKey))
            output.flush()

            session = ClientSession(clientId, socket, output)
            clients.add(session)

            val fragmentBuffer = ByteArrayOutputStream()
            var expectingContinuation = false

            while (running.get() && !session.isClosed()) {
                val frame = WsFrameCodec.decodeFrame(input) ?: break

                // RFC 6455 section 5.1: clients MUST mask all frames sent to the server.
                if (!frame.masked) {
                    session.sendClose(WsFrameCodec.CLOSE_PROTOCOL_ERROR, "Client frames must be masked")
                    break
                }

                when (frame.opcode) {
                    WsFrameCodec.OPCODE_PING -> {
                        session.sendPong(frame.payload)
                    }
                    WsFrameCodec.OPCODE_PONG -> {
                        // Heartbeat acknowledged.
                    }
                    WsFrameCodec.OPCODE_CLOSE -> {
                        session.sendClose(WsFrameCodec.CLOSE_NORMAL)
                        break
                    }
                    WsFrameCodec.OPCODE_BINARY -> {
                        session.sendClose(WsFrameCodec.CLOSE_UNSUPPORTED_DATA, "Text JSON-RPC frames only")
                        break
                    }
                    WsFrameCodec.OPCODE_TEXT -> {
                        if (frame.fin && !expectingContinuation) {
                            val text = String(frame.payload, StandardCharsets.UTF_8)
                            handleTextMessage(session, text)
                        } else if (!frame.fin && !expectingContinuation) {
                            fragmentBuffer.reset()
                            fragmentBuffer.write(frame.payload)
                            expectingContinuation = true
                        } else {
                            session.sendClose(WsFrameCodec.CLOSE_PROTOCOL_ERROR, "Unexpected text frame during fragmentation")
                            break
                        }
                    }
                    WsFrameCodec.OPCODE_CONTINUATION -> {
                        if (!expectingContinuation) {
                            session.sendClose(WsFrameCodec.CLOSE_PROTOCOL_ERROR, "Unexpected continuation frame")
                            break
                        }
                        fragmentBuffer.write(frame.payload)
                        if (fragmentBuffer.size() > WsFrameCodec.DEFAULT_MAX_PAYLOAD_BYTES) {
                            session.sendClose(WsFrameCodec.CLOSE_MESSAGE_TOO_BIG, "Message too large")
                            break
                        }
                        if (frame.fin) {
                            val text = fragmentBuffer.toString(StandardCharsets.UTF_8.name())
                            fragmentBuffer.reset()
                            expectingContinuation = false
                            handleTextMessage(session, text)
                        }
                    }
                    else -> {
                        session.sendClose(WsFrameCodec.CLOSE_PROTOCOL_ERROR, "Unsupported opcode: ${frame.opcode}")
                        break
                    }
                }
            }
        } catch (t: Throwable) {
            Log.d(TAG, "Client #$clientId disconnected: ${t.message}")
        } finally {
            if (session != null) {
                removeClient(session)
            } else {
                try {
                    socket.close()
                } catch (_: IOException) {
                    // Ignore close errors.
                }
            }
        }
    }

    private fun handleTextMessage(client: ClientSession, rawText: String) {
        val trimmed = rawText.trim()
        if (trimmed.isEmpty()) return

        val request = try {
            JSONObject(trimmed)
        } catch (e: JSONException) {
            sendError(client, JSONObject.NULL, ERR_PARSE_ERROR, "Invalid JSON: ${e.message}")
            return
        }

        val hasId = request.has("id") && !request.isNull("id")
        val id: Any = if (hasId) request.opt("id") ?: JSONObject.NULL else JSONObject.NULL

        if (request.optString("jsonrpc", "") != "2.0") {
            sendError(client, id, ERR_INVALID_REQUEST, "Expected jsonrpc '2.0'")
            return
        }

        val method = request.optString("method", "")
        if (method.isEmpty()) {
            sendError(client, id, ERR_INVALID_REQUEST, "Missing string field 'method'")
            return
        }

        val params: JSONObject? = when {
            !request.has("params") || request.isNull("params") -> null
            request.opt("params") is JSONObject -> request.getJSONObject("params")
            else -> {
                sendError(client, id, ERR_INVALID_PARAMS, "Field 'params' must be an object")
                return
            }
        }

        try {
            val result = handler.handle(method, params, client)
            if (hasId) {
                val response = JSONObject()
                    .put("jsonrpc", "2.0")
                    .put("id", id)
                    .put("result", result)
                client.sendText(response.toString())
            }
        } catch (e: JsonRpcException) {
            if (hasId) {
                sendError(client, id, e.code, e.message, e.data)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "Error handling RPC '$method': ${t.message}")
            if (hasId) {
                sendError(client, id, ERR_SERVER_ERROR, t.message ?: t.javaClass.simpleName)
            }
        }
    }

    private fun sendError(
        client: ClientSession,
        id: Any,
        code: Int,
        message: String,
        data: Any? = null,
    ) {
        val errorObj = JSONObject()
            .put("code", code)
            .put("message", message)
        if (data != null) {
            errorObj.put("data", data)
        }
        val response = JSONObject()
            .put("jsonrpc", "2.0")
            .put("id", id)
            .put("error", errorObj)
        try {
            client.sendText(response.toString())
        } catch (_: IOException) {
            removeClient(client)
        }
    }

    private fun removeClient(client: ClientSession) {
        subscribedClients.remove(client)
        clients.remove(client)
        client.closeQuietly()
    }

    companion object {
        private const val TAG = "MuseLocalWsServer"
        const val DEFAULT_HOST = "127.0.0.1"
        const val DEFAULT_PORT = 17420

        const val ERR_PARSE_ERROR = -32700
        const val ERR_INVALID_REQUEST = -32600
        const val ERR_METHOD_NOT_FOUND = -32601
        const val ERR_INVALID_PARAMS = -32602
        const val ERR_SERVER_ERROR = -32000
    }
}
