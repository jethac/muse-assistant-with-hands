# `muse-a11y-bridge` (Android Companion APK — Mode B Driver)

Lightweight Kotlin `AccessibilityService` installed into the Android emulator alongside Meta's official **Muse** app (`com.facebook.aura`).

## Why a Companion APK?
Polling `adb exec-out uiautomator dump` works for Phase 1 bring-up (Mode A), but incurs 500–1200 ms per frame and locks Android's UIAutomation slot. A dedicated `AccessibilityService` listening only to `com.facebook.aura` gives:

- **Push-based streaming deltas** (`TYPE_WINDOW_CONTENT_CHANGED`, `TYPE_VIEW_TEXT_CHANGED`) in <20 ms
- **Direct semantic actions** (`ACTION_CLICK`, `ACTION_SET_TEXT`, `ACTION_PASTE`, `ACTION_SCROLL_FORWARD`) without pixel heuristics
- **Instant arbitrary-length UTF-8 clipboard paste/copy** (preserving exact Markdown fences & `<hands_call>` XML)
- **Immediate detection of login/2FA/Sentinel modals** so the host surfaces `scrcpy` cleanly for human action

## Transport
- Listens strictly on `127.0.0.1:17420` inside the emulator (never exposed to LAN/Wi-Fi).
- Host connects over `adb forward tcp:17420 tcp:17420` using newline-framed JSON-RPC over WebSocket.

## Planned Enablement Commands (Phase 3)
```powershell
adb install -r app/build/outputs/apk/release/muse-a11y-bridge.apk
adb shell settings put secure enabled_accessibility_services com.jethac.musebridge/.MuseBridgeAccessibilityService
adb shell settings put secure accessibility_enabled 1
adb forward tcp:17420 tcp:17420
```
