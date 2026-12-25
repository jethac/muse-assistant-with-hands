# Android App Shim Design (`packages/app-shim` + `android/muse-a11y-bridge`)

The **App Shim** is the bridge that turns Meta's official Android app (**Muse from Meta**, package `com.facebook.aura`) inside an Android emulator into a reliable, programmable, streaming text-and-attachment RPC endpoint.

---

## 1. Android Emulator Setup (`com.facebook.aura`)

### Runtime Requirements
- **App:** *Muse from Meta* (`com.facebook.aura`) installed officially from Google Play Store.
- **Min OS:** Android 10 (API 29) or higher.
- **ABI:** `arm64-v8a` (64-bit ARM).

### Option A — Local Windows x86_64 Android SDK Emulator (Recommended Default)
Standard Android SDK Emulator (`%LOCALAPPDATA%\Android\Sdk\emulator\emulator.exe`) with a **Google Play x86_64** system image (API 34, 35, or 36) bundles Google's **`libndk_translation`** ARM64 binary translator out of the box, letting `arm64-v8a` Play Store apps install and run natively inside an x86_64 WHPX/AEHD VM.

Recommended dedicated AVD profile (`Muse_Bridge_API_35`):
- **System Image:** `system-images;android-35;google_apis_playstore;x86_64` (or API 36 equivalent)
- **RAM / Heap:** 4096 MB RAM, 512 MB VM heap, 8 GB userdata partition
- **Display:** `1080x2400` @ `420dpi` (standard tall phone geometry so chat composer + action bars stay clean and unclipped)
- **Hardware Accel:** WHPX / AEHD (`-gpu host` or `-gpu swiftshader_indirect` when running `-no-window`)

One-time interactive bootstrap:
1. Boot AVD **with window** (`emulator -avd Muse_Bridge_API_35 -no-snapshot-load`).
2. Sign in to Google Play Store, install **Muse from Meta** (`com.facebook.aura`).
3. Launch Muse and complete Meta account sign-in / 2FA interactively.
4. Disable emulator animations & keep screen awake via ADB:
   ```powershell
   adb shell settings put global window_animation_scale 0
   adb shell settings put global transition_animation_scale 0
   adb shell settings put global animator_duration_scale 0
   adb shell svc power stayon true
   ```
5. Save a clean Quick Boot snapshot (`adb emu avd snapshot save muse-ready`).
6. For daily headless runs: `emulator -avd Muse_Bridge_API_35 -snapshot muse-ready -no-window -no-audio -no-boot-anim`.
7. Whenever human intervention is needed, `muse-shim` spawns `scrcpy -s emulator-5554 --window-title "Muse Bridge (Action Required)"`.

### Option B — Native ARM64 Host (Waydroid / Redroid over ADB-TCP)
If you run an ARM64 Linux host on your LAN (e.g., Grace/GB10 or Raspberry Pi / Apple Silicon VM), `com.facebook.aura` runs with **zero ARM translation overhead** inside Waydroid/Redroid and exposes ADB over TCP (`adb connect <host>:5555`). Because `packages/app-shim` communicates exclusively through an ADB serial target, Option A and Option B are interchangeable via config.

---

## 2. Two-Tier Driver Architecture (`EmulatorDriver` Interface)

Both drivers implement the exact same TypeScript interface so we can ship fast in Mode A and upgrade seamlessly to Mode B:

```ts
export interface EmulatorDriver {
  readonly mode: 'adb-uiautomator' | 'a11y-bridge';
  connect(serial: string): Promise<void>;
  getForegroundApp(): Promise<{ packageName: string; activity: string; versionCode: number }>;
  dumpTree(): Promise<UiNode>;
  findNode(selector: SelectorChain): Promise<UiNode | null>;
  click(node: UiNode): Promise<void>;
  setTextOrPaste(node: UiNode, text: string): Promise<void>;
  readClipboard(): Promise<string>;
  watchTextDeltas(
    containerSelector: SelectorChain,
    onDelta: (snapshotText: string) => void,
    signal: AbortSignal,
  ): Promise<void>;
  pushAttachment(localPath: string, remoteName: string): Promise<string>;
  screenshot(): Promise<Buffer>;
}
```

### Mode A — Zero-APK Bootstrap Driver (`adb-uiautomator`)
Used for Phase 1 bring-up and fallback recovery:
- Uses `adb exec-out uiautomator dump /dev/tty` parsed into `UiNode`.
- Sets clipboard via a lightweight clipboard helper broadcast (or `adb shell cmd clipboard` on Android 13+) + `adb shell input keyevent 279` (`KEYCODE_PASTE`).
- Polls `uiautomator dump` every ~500 ms during generation, then taps Copy and reads clipboard.
- **Pros:** Zero Android compilation to start testing Muse immediately.
- **Cons:** ~500–1200 ms per poll, occasional `uiautomator` accessibility contention.

### Mode B — Production Companion APK (`android/muse-a11y-bridge`)
A tiny (<200 KB) Kotlin APK installed into the AVD (`adb install muse-a11y-bridge.apk`) and enabled once via ADB:
```powershell
adb shell settings put secure enabled_accessibility_services com.jethac.musebridge/.MuseBridgeAccessibilityService
adb shell settings put secure accessibility_enabled 1
adb forward tcp:17420 tcp:17420
```

Inside the APK:
- **`MuseBridgeAccessibilityService`** subscribes to `TYPE_WINDOW_CONTENT_CHANGED`, `TYPE_VIEW_TEXT_CHANGED`, `TYPE_WINDOW_STATE_CHANGED`, and `TYPE_VIEW_SCROLLED` filtered to `packageNames = ["com.facebook.aura"]`.
- **Embedded Localhost WebSocket Server** (`127.0.0.1:17420`, Ktor CIO or NanoWSD) bridged to the host exclusively over `adb forward`.
- **Capabilities over JSON-RPC WS:**
  - `tree.snapshot` — returns full live `AccessibilityNodeInfo` tree in <15 ms (including Jetpack Compose semantics / `testTag` / `contentDescription`).
  - `node.action` — invokes `ACTION_CLICK`, `ACTION_SET_TEXT`, `ACTION_PASTE`, `ACTION_SCROLL_FORWARD` directly on node IDs without coordinate math.
  - `clipboard.set` / `clipboard.get` — instant, UTF-8-safe, arbitrary-size clipboard access (with foreground transparent trampoline activity if Android 10+ background clipboard restrictions apply).
  - `stream.subscribe` — pushes live text deltas over WebSocket within ~20 ms of Muse rendering new tokens!
  - `screen.state` — detects login walls, 2FA prompts, CAPTCHAs, or Muse Sentinel approval dialogs in real time.

---

## 3. Versioned Selector Registry (`selectors/com.facebook.aura.yaml`)

Meta updates Android apps frequently. Hardcoding single resource IDs breaks on the first Play Store auto-update. Instead:

1. **Pin Play Store auto-updates OFF** inside the AVD so Muse only updates when you choose.
2. **Versioned Fallback Chains:** `muse-shim` queries `dumpsys package com.facebook.aura | findstr versionCode` on connect and loads the matching profile from `selectors/com.facebook.aura.yaml`.
3. Every logical UI element (`composer_input`, `send_button`, `stop_button`, `new_chat_button`, `sidebar_toggle`, `message_list`, `assistant_bubble_last`, `copy_button_last`, `attach_button`, `sentinel_approval_modal`, `login_wall`) has an ordered list of resilient strategies:
   - Exact `resourceId`
   - `contentDescription` regex (e.g., `/^(Send|Send message)$/i`)
   - Compose `testTag` / `className` + structural predicate (e.g., last `EditText` in bottom 20% of screen)
4. **Calibration CLI (`muse-shim inspect` & `muse-shim calibrate`):** Dumps the live Accessibility XML + PNG screenshot into a scratch report and validates every logical selector against the live screen before a session starts.
5. **Optional Tier-3 VLM Recovery (e.g., Google ARTEMIS / Local VLM):** Keep VLM UI agents *off* the hot path (3–5 s/step latency and lossy OCR). Only invoke an optional VLM recovery hook when `SELECTOR_DRIFT` or an unexpected promotional modal blocks deterministic selectors—dismiss once or recalibrate `com.facebook.aura.yaml`, then return immediately to Mode A/B.

---

## 4. Payload Injection & Attachment Relay

Coding sessions regularly send 5–40 KB prompts (system preamble + file slices + compiler traces + diffs).

| Payload Size / Type | Delivery Mechanism |
| :--- | :--- |
| **Standard turn (`<= 8 KB` UTF-8)** | `clipboard.set(text)` -> focus `composer_input` -> `ACTION_PASTE` (or `ACTION_SET_TEXT`) -> tap `send_button`. Takes <80 ms, preserves exact newlines, backticks, and Unicode. |
| **Large text / logs (`> 8 KB`)** | `hands-runtime` first trims/budgets tool output cleanly. If still larger than Muse's composer limit, `muse-shim` writes `/sdcard/Download/muse_bridge/turn_<n>.txt` via `adb push` and delivers it via Muse's attachment picker (or `am start -a android.intent.action.SEND -t text/plain --eu android.intent.extra.STREAM ... -p com.facebook.aura`) along with a short composer prompt: *"See attached `turn_14.txt` for `<hands_result>`."* |
| **Screenshots / Images** | Same `adb push` + attachment picker path — lets T3 Code pass UI screenshots or diagrams directly to Muse's multimodal vision! |

---

## 5. Streaming, Completion Detection & Lossless Extraction

A naïve `sleep(5)` breaks on long reasoning turns and wastes seconds on short replies. `muse-shim` runs a deterministic **Turn State Machine**:

```text
IDLE
  │  (inject prompt + click send_button)
  ▼
SUBMITTED ──(timeout 5s without bubble/spinner)──► RETRY_SEND / ERROR
  │  (new user bubble appears OR stop_button appears)
  ▼
STREAMING ──(accessibility text delta)──► emit SSE `turn.delta`
  │         ──(login/2FA/Sentinel detected)──► WAITING_FOR_HUMAN (launch scrcpy)
  │
  │  (stop_button GONE  AND  (copy_button VISIBLE OR send_button IDLE))
  ▼
STABILIZING (wait 600ms with identical text hash)
  │  (text changes -> back to STREAMING)
  │  (hash stable)
  ▼
CAPTURING
  │  1. Scroll to bottom of assistant bubble
  │  2. Tap native `copy_button_last`
  │  3. Read lossless Markdown from clipboard (fallback: concatenate bubble text nodes)
  ▼
DONE ──► emit SSE `turn.done` (full lossless Markdown) ──► release screen mutex
```

**Why Native "Copy" Button Capture Matters:**
Mobile chat UIs often virtualize long messages (`RecyclerView` / `LazyColumn`) and strip raw Markdown fences (` ```ts `) into styled Android `Spanned` text. Clicking Muse's own **Copy** icon puts the exact, raw, untruncated Markdown (including intact `<hands_call>` XML/JSON blocks!) onto the clipboard.

---

## 6. Host Shim HTTP/WS API (`127.0.0.1:7420`)

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/health` | `GET` | Emulator state, ADB serial, driver mode (`Mode A`/`Mode B`), Muse `versionCode`, screen state (`READY`, `LOGIN_REQUIRED`, `SENTINEL_PENDING`), selector self-test status. |
| `/sessions` | `POST` | Create a new Muse chat thread and bind it to a `t3SessionId` with an anchor tag `[T3:<shortId>]`. |
| `/sessions/:id/turn` | `POST` (SSE) | Enqueue a prompt (+ optional attachment paths) behind the screen mutex; streams `turn.queued`, `turn.started`, `turn.delta`, `turn.human_required`, `turn.done`, `turn.error`. |
| `/sessions/:id/cancel` | `POST` | Tap `stop_button` if active and release mutex. |
| `/ui/inspect` | `POST` | Dump live Accessibility tree + optional PNG screenshot for calibration/debugging. |
| `/human/view` | `POST` | Launch `scrcpy` window attached to the AVD so the user can interact directly. |
