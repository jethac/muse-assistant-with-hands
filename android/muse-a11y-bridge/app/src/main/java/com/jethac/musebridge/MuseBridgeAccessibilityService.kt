package com.jethac.musebridge

import android.accessibilityservice.AccessibilityService
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONObject
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/**
 * Mode B AccessibilityService companion bridge for Meta's Muse Android app (`com.facebook.aura`).
 *
 * Exposes a localhost-only JSON-RPC 2.0 WebSocket server (`127.0.0.1:17420`, reached from the host
 * over `adb forward tcp:17420 tcp:17420`) implementing all `A11yBridgeMethod` RPCs defined in
 * `packages/shared/src/contracts.ts`.
 */
class MuseBridgeAccessibilityService : AccessibilityService() {

    private val mainHandler = Handler(Looper.getMainLooper())
    private val serializer = UiTreeSerializer()
    private val snapshotLock = Any()

    private var wsServer: LocalWsServer? = null
    private var snapshotNodes: Map<String, AccessibilityNodeInfo> = emptyMap()
    private var snapshotOwnedNodes: List<AccessibilityNodeInfo> = emptyList()

    @Volatile
    private var lastPackageName: String = ""

    @Volatile
    private var lastActivity: String = ""

    @Volatile
    private var lastScreenState: String = STATE_APP_NOT_FOREGROUND

    @Volatile
    private var lastDeltaText: String = ""

    override fun onServiceConnected() {
        super.onServiceConnected()
        val server = LocalWsServer(
            host = LocalWsServer.DEFAULT_HOST,
            port = LocalWsServer.DEFAULT_PORT,
            handler = ::dispatchRpc,
        )
        wsServer = server
        try {
            server.start()
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to start LocalWsServer: ${t.message}", t)
        }
        Log.i(TAG, "MuseBridgeAccessibilityService connected (target=$TARGET_PACKAGE)")
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        val pkg = event.packageName?.toString() ?: ""

        // Ignore our own transparent clipboard trampoline activity so it never flaps screen state.
        if (pkg == packageName) return
        if (pkg != TARGET_PACKAGE) return

        lastPackageName = pkg
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            val cls = event.className?.toString() ?: ""
            if (cls.isNotEmpty() && !cls.startsWith("android.view.")) {
                lastActivity = cls
            }
            maybeBroadcastScreenStateChange()
        }

        val eventTypeName = when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED -> "TYPE_WINDOW_CONTENT_CHANGED"
            AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED -> "TYPE_VIEW_TEXT_CHANGED"
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> "TYPE_WINDOW_STATE_CHANGED"
            AccessibilityEvent.TYPE_VIEW_SCROLLED -> "TYPE_VIEW_SCROLLED"
            else -> return
        }

        val server = wsServer ?: return
        if (server.subscribedCount() > 0 && event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            val text = extractEventText(event)
            if (text.isNotEmpty() && text != lastDeltaText) {
                lastDeltaText = text
                val params = JSONObject()
                    .put("text", text)
                    .put("packageName", pkg)
                    .put("eventType", eventTypeName)
                    .put("timestampMs", System.currentTimeMillis())
                server.broadcastNotification("stream.delta", params)
            }
        }
    }

    override fun onInterrupt() {
        Log.w(TAG, "MuseBridgeAccessibilityService interrupted")
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        teardown()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        teardown()
        super.onDestroy()
    }

    private fun teardown() {
        wsServer?.stop()
        wsServer = null
        synchronized(snapshotLock) {
            UiTreeSerializer.releaseNodes(snapshotOwnedNodes)
            snapshotNodes = emptyMap()
            snapshotOwnedNodes = emptyList()
        }
    }

    private fun dispatchRpc(
        method: String,
        params: JSONObject?,
        client: LocalWsServer.ClientSession,
    ): JSONObject {
        return when (method) {
            "ping" -> JSONObject()
                .put("ok", true)
                .put("service", SERVICE_NAME)
                .put("version", SERVICE_VERSION)

            "screen.state" -> computeScreenStateJson()

            "tree.snapshot" -> takeTreeSnapshot()

            "node.action" -> performNodeAction(params)

            "clipboard.set" -> setClipboard(params)

            "clipboard.get" -> getClipboard()

            "stream.subscribe" -> {
                wsServer?.subscribe(client)
                JSONObject().put("subscribed", true)
            }

            "stream.unsubscribe" -> {
                wsServer?.unsubscribe(client)
                JSONObject().put("subscribed", false)
            }

            else -> throw LocalWsServer.JsonRpcException(
                LocalWsServer.ERR_METHOD_NOT_FOUND,
                "Unknown method: $method",
            )
        }
    }

    private fun getTargetRoot(): AccessibilityNodeInfo? {
        val active = rootInActiveWindow
        if (active != null) {
            val pkg = active.packageName?.toString() ?: ""
            if (pkg == TARGET_PACKAGE) {
                return active
            }
            if (pkg != packageName) {
                return active
            }
        }

        // Fall back to interactive window list when active window is null or our own trampoline.
        val windowList: List<AccessibilityWindowInfo> = try {
            windows ?: emptyList()
        } catch (_: Throwable) {
            emptyList()
        }
        for (window in windowList) {
            val winRoot = window.root ?: continue
            if (winRoot.packageName?.toString() == TARGET_PACKAGE) {
                return winRoot
            }
            UiTreeSerializer.releaseNodes(listOf(winRoot))
        }
        return active
    }

    private fun computeScreenStateJson(): JSONObject {
        val root = getTargetRoot()
        val pkg = root?.packageName?.toString() ?: lastPackageName

        val screenState = if (root == null) {
            STATE_APP_NOT_FOREGROUND
        } else if (pkg == packageName) {
            lastScreenState
        } else if (pkg != TARGET_PACKAGE) {
            STATE_APP_NOT_FOREGROUND
        } else {
            detectAuraScreenState(root)
        }
        if (root != null) {
            UiTreeSerializer.releaseNodes(listOf(root))
        }

        if (pkg != packageName) {
            lastScreenState = screenState
            if (pkg.isNotEmpty()) {
                lastPackageName = pkg
            }
        }

        return JSONObject()
            .put("screenState", screenState)
            .put("packageName", if (pkg == packageName) TARGET_PACKAGE else pkg)
            .put("activity", lastActivity)
    }

    private fun maybeBroadcastScreenStateChange() {
        val server = wsServer ?: return
        val prevState = lastScreenState
        val stateJson = computeScreenStateJson()
        val currentState = stateJson.optString("screenState")
        if (currentState != prevState && server.subscribedCount() > 0) {
            server.broadcastNotification("screen.stateChanged", stateJson)
        }
    }

    /**
     * Scans visible UI chrome (short labels / buttons / dialog headers) for login walls
     * and Muse Sentinel approval modals aligned with `selectors/com.facebook.aura.yaml`.
     */
    private fun detectAuraScreenState(root: AccessibilityNodeInfo): String {
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        val transientChildren = ArrayList<AccessibilityNodeInfo>()
        queue.add(root)
        var visited = 0
        var sawLogin = false
        var sawSentinel = false

        try {
            while (queue.isNotEmpty() && visited < STATE_SCAN_NODE_LIMIT) {
                val node = queue.removeFirst()
                visited++

                val viewId = node.viewIdResourceName?.trim().orEmpty()
                val desc = node.contentDescription?.toString()?.trim().orEmpty()
                if (isChatContentNode(viewId, desc)) {
                    continue
                }

                val text = node.text?.toString()?.trim().orEmpty()
                val cls = node.className?.toString().orEmpty()
                val isControl = node.isClickable ||
                    cls.contains("Button", ignoreCase = true) ||
                    cls.contains("Dialog", ignoreCase = true)

                // Limit matching to short UI chrome so long assistant prose does not false-positive.
                val checkText = if (text.isNotEmpty() && text.length <= MAX_CHROME_TEXT_LEN && isControl) text else ""
                val checkDesc = if (desc.isNotEmpty() && desc.length <= MAX_CHROME_TEXT_LEN && isControl) desc else ""

                if (checkText.isNotEmpty() || checkDesc.isNotEmpty()) {
                    val sample = if (checkText.isNotEmpty() && checkDesc.isNotEmpty()) {
                        "$checkText $checkDesc"
                    } else {
                        checkText + checkDesc
                    }
                    if (SENTINEL_REGEX.containsMatchIn(sample)) {
                        sawSentinel = true
                        break
                    }
                    if (LOGIN_WALL_REGEX.containsMatchIn(sample)) {
                        sawLogin = true
                    }
                }

                val childCount = node.childCount
                for (i in 0 until childCount) {
                    if (visited + queue.size >= STATE_SCAN_NODE_LIMIT) break
                    node.getChild(i)?.let {
                        transientChildren.add(it)
                        queue.add(it)
                    }
                }
            }
        } finally {
            UiTreeSerializer.releaseNodes(transientChildren)
        }

        return when {
            sawSentinel -> STATE_SENTINEL_PENDING
            sawLogin -> STATE_LOGIN_REQUIRED
            else -> STATE_READY
        }
    }

    private fun takeTreeSnapshot(): JSONObject {
        val root = getTargetRoot()
            ?: throw LocalWsServer.JsonRpcException(
                LocalWsServer.ERR_SERVER_ERROR,
                "No active accessibility window available",
            )

        val snapshot = serializer.snapshot(root)
        synchronized(snapshotLock) {
            val oldOwned = snapshotOwnedNodes
            snapshotNodes = snapshot.nodeMap
            snapshotOwnedNodes = snapshot.ownedNodes
            UiTreeSerializer.releaseNodes(oldOwned)
        }

        return JSONObject().put("root", snapshot.rootJson)
    }

    private fun performNodeAction(params: JSONObject?): JSONObject {
        if (params == null) {
            throw LocalWsServer.JsonRpcException(LocalWsServer.ERR_INVALID_PARAMS, "Missing params")
        }
        val nodeId = params.optString("nodeId", "")
        val action = params.optString("action", "")
        if (nodeId.isEmpty() || action.isEmpty()) {
            throw LocalWsServer.JsonRpcException(
                LocalWsServer.ERR_INVALID_PARAMS,
                "Params 'nodeId' and 'action' are required",
            )
        }

        val ok = synchronized(snapshotLock) {
            val node = snapshotNodes[nodeId]
                ?: throw LocalWsServer.JsonRpcException(
                    LocalWsServer.ERR_SERVER_ERROR,
                    "Node '$nodeId' not found in current snapshot; call tree.snapshot first",
                )

            when (action) {
                "click" -> node.performAction(AccessibilityNodeInfo.ACTION_CLICK)

                "focus" -> node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)

                "scroll_forward" -> node.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)

                "paste" -> {
                    node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
                    node.performAction(AccessibilityNodeInfo.ACTION_PASTE)
                }

                "set_text" -> {
                    if (!params.has("text")) {
                        throw LocalWsServer.JsonRpcException(
                            LocalWsServer.ERR_INVALID_PARAMS,
                            "Param 'text' is required for action 'set_text'",
                        )
                    }
                    val text = params.optString("text", "")
                    val args = Bundle().apply {
                        putCharSequence(
                            AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                            text,
                        )
                    }
                    node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
                }

                else -> throw LocalWsServer.JsonRpcException(
                    LocalWsServer.ERR_INVALID_PARAMS,
                    "Unsupported node action: '$action'",
                )
            }
        }

        return JSONObject()
            .put("ok", ok)
            .put("nodeId", nodeId)
            .put("action", action)
    }

    private fun setClipboard(params: JSONObject?): JSONObject {
        if (params == null || !params.has("text")) {
            throw LocalWsServer.JsonRpcException(
                LocalWsServer.ERR_INVALID_PARAMS,
                "Param 'text' is required for clipboard.set",
            )
        }
        val text = params.optString("text", "")

        val directOk = runOnMainBlocking {
            val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            clipboard.setPrimaryClip(ClipData.newPlainText(CLIP_LABEL, text))
            true
        }

        if (!directOk) {
            val res = ClipboardTrampolineActivity.launchSet(this, text)
            if (!res.ok) {
                throw LocalWsServer.JsonRpcException(
                    LocalWsServer.ERR_SERVER_ERROR,
                    "clipboard.set failed: ${res.error}",
                )
            }
        }

        return JSONObject()
            .put("ok", true)
            .put("length", text.length)
    }

    private fun getClipboard(): JSONObject {
        // Android 10+ (API 29+) restricts background clipboard reads; trampoline guarantees focus.
        val direct = try {
            runOnMainBlockingOrNull {
                val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                if (clipboard.hasPrimaryClip()) {
                    val value = ClipboardTrampolineActivity.readPrimaryClipText(clipboard)
                    value.ifEmpty { null }
                } else {
                    null
                }
            }
        } catch (_: Throwable) {
            null
        }

        if (direct != null) {
            return JSONObject().put("text", direct)
        }

        val res = ClipboardTrampolineActivity.launchGet(this)
        if (!res.ok) {
            throw LocalWsServer.JsonRpcException(
                LocalWsServer.ERR_SERVER_ERROR,
                "clipboard.get failed: ${res.error}",
            )
        }
        return JSONObject().put("text", res.text)
    }

    private fun runOnMainBlocking(block: () -> Boolean): Boolean {
        return try {
            runOnMainBlockingOrNull(block) ?: false
        } catch (_: Throwable) {
            false
        }
    }

    private fun <T> runOnMainBlockingOrNull(block: () -> T): T? {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return block()
        }
        val future = CompletableFuture<T>()
        mainHandler.post {
            try {
                future.complete(block())
            } catch (t: Throwable) {
                future.completeExceptionally(t)
            }
        }
        return future.get(MAIN_THREAD_TIMEOUT_MS, TimeUnit.MILLISECONDS)
    }

    private fun extractEventText(event: AccessibilityEvent): String {
        val joined = event.text
            ?.mapNotNull { it?.toString()?.trim() }
            ?.filter { it.isNotEmpty() }
            ?.joinToString("\n")
            .orEmpty()
        if (joined.isNotEmpty()) return joined

        val source = event.source ?: return ""
        return try {
            source.text?.toString()?.trim()
                ?: source.contentDescription?.toString()?.trim()
                ?: ""
        } finally {
            UiTreeSerializer.releaseNodes(listOf(source))
        }
    }

    companion object {
        private const val TAG = "MuseA11yBridge"
        const val SERVICE_NAME = "muse-a11y-bridge"
        const val SERVICE_VERSION = "0.1.0"
        const val TARGET_PACKAGE = "com.facebook.aura"

        private const val STATE_READY = "READY"
        private const val STATE_APP_NOT_FOREGROUND = "APP_NOT_FOREGROUND"
        private const val STATE_LOGIN_REQUIRED = "LOGIN_REQUIRED"
        private const val STATE_SENTINEL_PENDING = "SENTINEL_PENDING"

        private const val CLIP_LABEL = "muse-bridge"
        private const val MAIN_THREAD_TIMEOUT_MS = 1500L
        private const val STATE_SCAN_NODE_LIMIT = 400
        private const val MAX_CHROME_TEXT_LEN = 48

        private val CHAT_CONTENT_TAGS = setOf(
            "hatch-message-user",
            "hatch-message-assistant",
            "hatch-message-assistant-latest",
            "hatch-message-input",
        )

        private fun isChatContentNode(viewId: String, contentDesc: String): Boolean {
            for (tag in CHAT_CONTENT_TAGS) {
                if (viewId.endsWith(tag) || contentDesc == tag) return true
            }
            return false
        }

        private val LOGIN_WALL_REGEX = Regex(
            "(?i)^(log in|sign in|continue with meta|enter verification code|two-factor authentication)$",
        )
        private val SENTINEL_REGEX = Regex(
            "(?i)^(approve|allow muse|confirm action|approve action|deny action|sentinel approval|permission required)$",
        )
    }
}
