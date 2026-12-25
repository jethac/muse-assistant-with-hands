#!/usr/bin/env bash
set -euo pipefail

AVD_NAME="${MUSE_AVD_NAME:-Medium_Phone_API_36.1}"
SNAPSHOT="${MUSE_AVD_SNAPSHOT:-muse-ready}"
SERIAL="${MUSE_ANDROID_SERIAL:-emulator-5554}"
API_PORT="${MUSE_STUDIO_API_PORT:-7430}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if ! adb devices | grep -qE "^${SERIAL}[[:space:]]+device$"; then
  EMU_BIN="${ANDROID_HOME:-$HOME/Android/Sdk}/emulator/emulator"
  [[ -x "$EMU_BIN" ]] || EMU_BIN="$(command -v emulator)"
  echo "Booting Android Emulator (${AVD_NAME})..."
  nohup "$EMU_BIN" -avd "$AVD_NAME" -snapshot "$SNAPSHOT" -no-boot-anim -gpu auto -no-metrics >/dev/null 2>&1 &
  for _ in $(seq 1 30); do
    if adb devices | grep -qE "^${SERIAL}[[:space:]]+device$"; then
      break
    fi
    sleep 2
  done
fi

adb -s "$SERIAL" shell settings put secure stylus_handwriting_enabled 0 >/dev/null || true
adb -s "$SERIAL" shell settings put secure show_ime_with_hard_keyboard 0 >/dev/null || true
adb -s "$SERIAL" shell am start -n com.facebook.aura/.main.AuraMainActivity >/dev/null || true

if ! curl -fsS "http://127.0.0.1:${API_PORT}/api/health" >/dev/null 2>&1; then
  STUDIO_BIN="${MUSE_STUDIO_BIN:-${REPO_ROOT}/desktop/target/release/muse-hands-studio}"
  [[ -x "$STUDIO_BIN" ]] || STUDIO_BIN="${REPO_ROOT}/desktop/target/debug/muse-hands-studio"
  echo "Starting Muse Hands Studio (${STUDIO_BIN})..."
  nohup "$STUDIO_BIN" --dark --api-port "$API_PORT" --repo "$REPO_ROOT" --workspace "$REPO_ROOT" >/dev/null 2>&1 &
  for _ in $(seq 1 20); do
    curl -fsS "http://127.0.0.1:${API_PORT}/api/health" >/dev/null 2>&1 && break
    sleep 1
  done
fi

curl -fsS -X POST "http://127.0.0.1:${API_PORT}/api/action" \
  -H 'Content-Type: application/json' \
  -d '{"type":"invoke_command","command_id":"daemon.start_all"}' >/dev/null

echo "Started Muse Hands Studio (http://127.0.0.1:${API_PORT}) and daemons."
