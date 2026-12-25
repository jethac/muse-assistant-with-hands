package com.jethac.musebridge

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Transparent helper activity that briefly takes window focus so Android 10+ (API 29+)
 * allows reading or writing the primary clipboard reliably from [MuseBridgeAccessibilityService].
 */
class ClipboardTrampolineActivity : Activity() {

    private var executed = false
    private val mainHandler = Handler(Looper.getMainLooper())
    private var requestId: Long = -1L

    private val fallbackRunnable = Runnable {
        executeAndFinish()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestId = intent?.getLongExtra(EXTRA_REQUEST_ID, -1L) ?: -1L
        disableTransition()

        // Safety fallback in case a headless emulator delays onWindowFocusChanged.
        mainHandler.postDelayed(fallbackRunnable, FOCUS_FALLBACK_DELAY_MS)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            executeAndFinish()
        }
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(fallbackRunnable)
        val pending = pendingRequests.remove(requestId)
        pending?.complete(ClipboardResult(ok = false, text = "", error = "Trampoline destroyed before completing"))
        super.onDestroy()
    }

    private fun executeAndFinish() {
        if (executed) return
        executed = true
        mainHandler.removeCallbacks(fallbackRunnable)

        val op = intent?.getStringExtra(EXTRA_OPERATION) ?: OP_GET
        val result = try {
            val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            when (op) {
                OP_SET -> {
                    val text = intent?.getStringExtra(EXTRA_TEXT) ?: ""
                    clipboard.setPrimaryClip(ClipData.newPlainText(CLIP_LABEL, text))
                    ClipboardResult(ok = true, text = text)
                }
                OP_GET -> {
                    val text = readPrimaryClipText(clipboard)
                    ClipboardResult(ok = true, text = text)
                }
                else -> ClipboardResult(ok = false, text = "", error = "Unknown clipboard op: $op")
            }
        } catch (t: Throwable) {
            ClipboardResult(ok = false, text = "", error = t.message ?: t.javaClass.simpleName)
        }

        pendingRequests.remove(requestId)?.complete(result)
        finish()
        disableTransition()
    }

    @Suppress("DEPRECATION")
    private fun disableTransition() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            overrideActivityTransition(OVERRIDE_TRANSITION_OPEN, 0, 0)
            overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0)
        } else {
            overridePendingTransition(0, 0)
        }
    }

    data class ClipboardResult(
        val ok: Boolean,
        val text: String,
        val error: String? = null,
    )

    companion object {
        private const val EXTRA_REQUEST_ID = "req_id"
        private const val EXTRA_OPERATION = "op"
        private const val EXTRA_TEXT = "text"
        private const val OP_GET = "get"
        private const val OP_SET = "set"
        private const val CLIP_LABEL = "muse-bridge"
        private const val FOCUS_FALLBACK_DELAY_MS = 180L
        private const val DEFAULT_TIMEOUT_MS = 2500L

        private val nextId = AtomicLong(1L)
        private val pendingRequests = ConcurrentHashMap<Long, CompletableFuture<ClipboardResult>>()

        fun readPrimaryClipText(clipboard: ClipboardManager): String {
            val clip = clipboard.primaryClip ?: return ""
            if (clip.itemCount <= 0) return ""
            val item = clip.getItemAt(0) ?: return ""
            return item.text?.toString() ?: ""
        }

        fun launchGet(context: Context, timeoutMs: Long = DEFAULT_TIMEOUT_MS): ClipboardResult =
            launch(context, OP_GET, null, timeoutMs)

        fun launchSet(context: Context, text: String, timeoutMs: Long = DEFAULT_TIMEOUT_MS): ClipboardResult =
            launch(context, OP_SET, text, timeoutMs)

        private fun launch(
            context: Context,
            operation: String,
            text: String?,
            timeoutMs: Long,
        ): ClipboardResult {
            val id = nextId.getAndIncrement()
            val future = CompletableFuture<ClipboardResult>()
            pendingRequests[id] = future

            val launchIntent = Intent(context, ClipboardTrampolineActivity::class.java).apply {
                addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_NO_ANIMATION or
                        Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS,
                )
                putExtra(EXTRA_REQUEST_ID, id)
                putExtra(EXTRA_OPERATION, operation)
                if (text != null) {
                    putExtra(EXTRA_TEXT, text)
                }
            }

            return try {
                context.startActivity(launchIntent)
                future.get(timeoutMs, TimeUnit.MILLISECONDS)
            } catch (t: Throwable) {
                pendingRequests.remove(id)
                ClipboardResult(ok = false, text = "", error = t.message ?: t.javaClass.simpleName)
            }
        }
    }
}
