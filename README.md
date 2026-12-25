# muse-assistant-with-hands

**Give Meta's official Muse Android app (`com.facebook.aura`) local workstation hands and drive it natively from T3 Code (or any ACP / MCP client).**

Meta's official **Muse** app runs an autonomous personal AI agent backed by Meta's cloud runtime, but it has no direct access to your local filesystem, git worktrees, compilers, tests, or IDE control plane. `muse-assistant-with-hands` bridges that gap cleanly **without patching the APK, spoofing Play Integrity, or MITMing TLS**:

- **Zero-Tamper Android Emulator Bridge (`packages/app-shim` + `android/muse-a11y-bridge`)** — Drives the unmodified Play Store **Muse from Meta** app (`com.facebook.aura`) over Android Accessibility (`adb forward` WebSocket JSON-RPC 2.0) or pure ADB fallback, exposing a streaming multi-session HTTP/SSE daemon at `127.0.0.1:7420`.
- **Full Multimodal Parity** — Uploads image attachments natively through Android's Photo Picker (with full-sheet expansion and multi-image selection up to 10 photos), captures Muse TTS voice messages silently via `scrcpy-server` raw PCM + `-16 LUFS` FFmpeg AAC encoding, recovers lossless raw Markdown embeds via native long-press `Copy`, and catches proactive/background Muse sub-agent updates posted while idle.
- **Local "Hands" Tool Runtime (`packages/hands-runtime`)** — Workspace-jailed filesystem (`fs_read`, `fs_edit`, `fs_write`, `fs_glob`, `fs_grep`), scoped terminal (`shell_run`), git helpers, and workspace bundle/patch helpers.
- **VM Filesystem Bridge MCP (`packages/hands-mcp`)** — Streamable HTTP MCP server (`127.0.0.1:7422/mcp`) for exposing local Hands + `workspace_pull_bundle` / `workspace_push_patch` to Muse Custom Connectors.
- **Native T3 Code ACP Server (`packages/acp-server`)** — Speaks **Agent Client Protocol (ACP)** JSON-RPC 2.0 over `stdio` (`promptCapabilities.image`, streaming updates, `session/resume`, diff previews, cancellation, `session/request_permission`, and stdio/HTTP MCP tool forwarding).
- **Optional OpenAI-Compatible Proxy (`packages/openai-proxy`)** — Translates `/v1/chat/completions` + OpenAI `tool_calls` over SSE at `127.0.0.1:7421/v1`.
- **Muse Hands Studio Desktop App (`desktop/`)** — Native Rust + [`jethac/slint`](https://github.com/jethac/slint) + [`splatterfacegames/jethaforge`](https://github.com/splatterfacegames/jethaforge) dockable desktop workbench supervising the daemons, live emulator state, chat console, selector inspector, and diff approval gate — with an embedded **REST + SSE + Streamable HTTP MCP control plane (`127.0.0.1:7430`)**.

---

## System Topology

```text
T3 Code / Any ACP Client
   │  ACP (JSON-RPC 2.0 over stdio: session/new, session/resume,
   │       session/prompt, session/update, session/request_permission, session/cancel)
   ▼
muse-hands-acp  (ReAct / <hands_call> Loop + MCP Client Bridge)
   ├──► packages/hands-runtime   (Workspace-jailed FS, grep, git, shell, bundle/patch)
   └──► packages/app-shim        (HTTP/SSE daemon @ 127.0.0.1:7420, single-flight screen mutex)
           │  ADB forward WS -> com.jethac.musebridge (AccessibilityService)
           ▼
        Android Emulator AVD (Google Play API 36, Quick Boot snapshot `muse-ready`)
           └── com.facebook.aura (Official Meta Muse App)
           └── scrcpy-server (raw PCM voice-clip capture & human login/2FA handoff)

Muse Hands Studio (`desktop/`, 127.0.0.1:7430)
   └── Supervises app-shim (:7420), hands-mcp (:7422), openai-proxy (:7421)
   └── Exposes REST + SSE + 12-tool Streamable HTTP MCP control plane
```

---

## Prerequisites

- **Node.js 22+** (`npm` workspaces)
- **Android SDK** (`platform-tools` / `adb` + `emulator` with a Google Play API 35/36 AVD, e.g. `Medium_Phone_API_36.1`)
- **Official Meta Muse APK** (`com.facebook.aura`, installed from Google Play or sideloaded into your AVD and signed in once)
- **Optional (for Muse voice-note capture):** [`scrcpy`](https://github.com/Genymobile/scrcpy) + [`ffmpeg`](https://ffmpeg.org/)
- **Optional (for building the native desktop workbench from source):** Rust toolchain (edition 2024) + Java 21 (for building `android/muse-a11y-bridge` APK)

---

## Quickstart

### 1. Install & Build TypeScript Packages

```bash
git clone https://github.com/jethac/muse-assistant-with-hands.git
cd muse-assistant-with-hands
npm install
npm run build
npm test
```

### 2. Install the Companion Accessibility Bridge APK on Your Emulator

Grab `muse-a11y-bridge.apk` from the [GitHub Releases](https://github.com/jethac/muse-assistant-with-hands/releases) page (or build it from `android/muse-a11y-bridge`), install it, and enable the service:

```bash
adb install -r muse-a11y-bridge.apk
adb shell settings put secure enabled_accessibility_services com.jethac.musebridge/.MuseBridgeAccessibilityService
adb shell settings put secure accessibility_enabled 1
```

Sign into **Muse from Meta** (`com.facebook.aura`) once inside the emulator and save a Quick Boot snapshot named `muse-ready` so future boots resume signed in.

### 3. Run Muse Hands Studio (or `app-shim` Headless)

**Option A — Native Desktop Studio (GUI + Daemon Supervisor + MCP Control Plane):**

```bash
# Build from source (or download muse-hands-studio from GitHub Releases)
cargo build --manifest-path desktop/Cargo.toml --release

# Windows PowerShell helper (boots AVD + Studio + starts all daemons)
pwsh ./scripts/start-studio.ps1

# macOS / Linux helper
./scripts/start-studio.sh
```

**Option B — Headless CLI (`app-shim` only):**

```bash
node packages/app-shim/dist/cli.js serve --driver a11y-bridge --serial emulator-5554 --port 7420
```

Verify health:

```bash
curl http://127.0.0.1:7420/health
# -> {"ok":true,"serial":"emulator-5554","driverMode":"a11y-bridge","packageName":"com.facebook.aura","screenState":"READY",...}
```

### 4. Wire into T3 Code as a Local ACP Provider

In T3 Code (`Settings → Providers → Add provider → Local ACP`), point to `packages/acp-server/dist/cli.js`:

```json
{
  "name": "Meta Muse (Android + Hands)",
  "command": "node",
  "args": [
    "<path-to-repo>/packages/acp-server/dist/cli.js"
  ],
  "env": {
    "MUSE_SHIM_URL": "http://127.0.0.1:7420",
    "MUSE_PERMISSION_POLICY": "strict",
    "MUSE_REDACT_SECRETS": "1"
  }
}
```

Optionally connect **Muse Hands Studio's MCP server** (`http://127.0.0.1:7430/mcp`) so any agent can inspect the emulator UI tree, restart daemons, or approve diffs programmatically.

---

## Repository Layout

```text
muse-assistant-with-hands/
├── packages/
│   ├── shared/              # Protocol schemas, XML <hands_call> parser, config helpers
│   ├── app-shim/            # ADB/A11y drivers, Photo Picker upload, voice capture, HTTP/SSE daemon
│   ├── hands-runtime/       # Workspace-jailed FS, grep, git, shell, bundle/patch engine
│   ├── hands-mcp/           # Streamable HTTP MCP server + VM bundle/patch bridge (:7422)
│   ├── acp-server/          # T3 Code ACP stdio server + ReAct loop + MCP client forwarding
│   └── openai-proxy/        # Optional OpenAI /v1/chat/completions adapter (:7421)
├── android/
│   └── muse-a11y-bridge/    # Kotlin AccessibilityService companion APK + local WebSocket server
├── desktop/                 # Native Rust + Slint (JethaForge) Studio UI + REST/SSE/MCP server (:7430)
├── selectors/
│   └── com.facebook.aura.yaml  # Versioned Accessibility selector registry per Muse versionCode
├── scripts/
│   ├── start-studio.ps1     # Windows one-command AVD + Studio launcher
│   └── start-studio.sh      # POSIX one-command AVD + Studio launcher
└── docs/                    # Architecture, App Shim, Hands/ACP, FS Bridge, and Desktop Studio specs
```

---

## Documentation

| Document | Covers |
| :--- | :--- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | End-to-end 5-layer architecture, turn lifecycle, concurrency, security & compliance boundaries. |
| [docs/APP_SHIM.md](docs/APP_SHIM.md) | AVD setup, Mode A (ADB) vs Mode B (Kotlin AccessibilityService), payload injection, lossless copy capture, selector versioning, and human login/Sentinel handoff. |
| [docs/HANDS_AND_ACP.md](docs/HANDS_AND_ACP.md) | `<hands_call>` wire protocol, cloud-VM vs local-workstation boundary, workspace jail, MCP forwarding, and T3 Code ACP registration. |
| [docs/FS_BRIDGE.md](docs/FS_BRIDGE.md) | 3-tier filesystem bridge between Muse's cloud VM and your local repo (`hands-mcp`, `workspace_pull_bundle`/`workspace_push_patch`, and ADB relay). |
| [docs/DESKTOP_STUDIO.md](docs/DESKTOP_STUDIO.md) | Native Rust + Slint + JethaForge desktop workbench and its 12-tool REST/SSE/MCP control plane (`127.0.0.1:7430`). |

---

## License

[MIT](LICENSE)
