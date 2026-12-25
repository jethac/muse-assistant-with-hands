package com.jethac.musebridge

import android.graphics.Rect
import android.os.Build
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject

/**
 * Serializes live [AccessibilityNodeInfo] trees into the exact `UiNode` JSON schema
 * defined in `packages/shared/src/contracts.ts`:
 *
 * ```json
 * {
 *   "id": "n0",
 *   "className": "android.widget.FrameLayout",
 *   "resourceId": "...",       // omitted when null/empty
 *   "text": "...",             // omitted when null/empty
 *   "contentDesc": "...",      // omitted when null/empty
 *   "clickable": false,
 *   "editable": false,
 *   "scrollable": false,
 *   "bounds": { "left": 0, "top": 0, "right": 1080, "bottom": 2400 },
 *   "children": []
 * }
 * ```
 */
class UiTreeSerializer(
    private val maxDepth: Int = DEFAULT_MAX_DEPTH,
    private val maxNodes: Int = DEFAULT_MAX_NODES,
) {
    data class SnapshotResult(
        val rootJson: JSONObject,
        val nodeMap: Map<String, AccessibilityNodeInfo>,
        val ownedNodes: List<AccessibilityNodeInfo>,
    )

    fun snapshot(root: AccessibilityNodeInfo): SnapshotResult {
        val nodeMap = LinkedHashMap<String, AccessibilityNodeInfo>()
        val ownedNodes = ArrayList<AccessibilityNodeInfo>()
        val counter = intArrayOf(0)
        val rect = Rect()

        val rootJson = serializeNode(
            node = root,
            depth = 0,
            counter = counter,
            rect = rect,
            nodeMap = nodeMap,
            ownedNodes = ownedNodes,
        )

        return SnapshotResult(
            rootJson = rootJson,
            nodeMap = nodeMap,
            ownedNodes = ownedNodes,
        )
    }

    private fun serializeNode(
        node: AccessibilityNodeInfo,
        depth: Int,
        counter: IntArray,
        rect: Rect,
        nodeMap: MutableMap<String, AccessibilityNodeInfo>,
        ownedNodes: MutableList<AccessibilityNodeInfo>,
    ): JSONObject {
        val nodeId = "n${counter[0]++}"
        nodeMap[nodeId] = node
        ownedNodes.add(node)

        node.getBoundsInScreen(rect)
        val boundsJson = JSONObject()
            .put("left", rect.left)
            .put("top", rect.top)
            .put("right", rect.right)
            .put("bottom", rect.bottom)

        val obj = JSONObject()
            .put("id", nodeId)
            .put("className", node.className?.toString() ?: "")
            .put("clickable", node.isClickable)
            .put("editable", node.isEditable)
            .put("scrollable", node.isScrollable)
            .put("bounds", boundsJson)

        val resourceId = node.viewIdResourceName
        if (!resourceId.isNullOrEmpty()) {
            obj.put("resourceId", resourceId)
        }

        val text = node.text?.toString()
        if (!text.isNullOrEmpty()) {
            obj.put("text", text)
        }

        val contentDesc = node.contentDescription?.toString()
        if (!contentDesc.isNullOrEmpty()) {
            obj.put("contentDesc", contentDesc)
        }

        val childrenJson = JSONArray()
        if (depth < maxDepth && counter[0] < maxNodes) {
            val childCount = node.childCount
            for (i in 0 until childCount) {
                if (counter[0] >= maxNodes) break
                val child = node.getChild(i) ?: continue
                childrenJson.put(
                    serializeNode(
                        node = child,
                        depth = depth + 1,
                        counter = counter,
                        rect = rect,
                        nodeMap = nodeMap,
                        ownedNodes = ownedNodes,
                    ),
                )
            }
        }
        obj.put("children", childrenJson)
        return obj
    }

    companion object {
        const val DEFAULT_MAX_DEPTH = 64
        const val DEFAULT_MAX_NODES = 4000

        /**
         * Safely recycles nodes on Android < 14 (API 34), where `recycle()` is still meaningful.
         */
        @Suppress("DEPRECATION")
        fun releaseNodes(nodes: Collection<AccessibilityNodeInfo>) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                return
            }
            for (node in nodes) {
                try {
                    node.recycle()
                } catch (_: Throwable) {
                    // Already recycled or invalidated by system.
                }
            }
        }
    }
}
