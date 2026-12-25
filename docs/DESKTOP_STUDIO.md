# Muse Hands Studio — Native Slint Desktop App & Agent Control API (`desktop/`)

**Muse Hands Studio** (`muse-hands-studio`) is a commercial-grade native desktop application built on **Rust + [`jethac/slint`](https://github.com/jethac/slint) + JethaForge (`tools-frontend-slint`)** that wraps the entire Android emulator shim, local Hands runtime, VM MCP filesystem bridge, and T3 Code ACP workflow in one cohesive, dockable desktop workspace — **with 100% agent parity via an embedded REST + SSE + Streamable HTTP MCP control plane (`127.0.0.1:7430`)**.

---

## Architecture: Human & Agent Parity

Every action — whether triggered by clicking a button in Slint, pressing `Ctrl+K` in the Command Palette, or an AI agent calling an MCP tool — routes through one canonical **`StudioController`** (`desktop/src/controller.rs`):

```text
Human Operator (Slint UI + Ctrl+K)          AI Agent (T3 Code / Antigravity / Claude / Muse)
              │                                       │  HTTP REST (/api/*) + SSE (/api/events)
              │                                       │  Streamable HTTP MCP (/mcp, 12 tools + 4 resources)
              ▼                                       ▼
         ┌───────────────────────────────────────────────────────┐
         │      StudioController (Canonical State + EventBus)    │
         │  • Live sync to Slint UI via invoke_from_event_loop   │
         │  • Process Supervisor (app-shim, hands-mcp, proxy)    │
         │  • App Shim HTTP/SSE Bridge (:7420)                   │
         │  • Native Permission Broker (/api/permission)         │
         └───────────────────────────────────────────────────────┘
```

---

## Dockable Workspace Panels

| Panel ID | Title | Purpose |
| :--- | :--- | :--- |
| `sessions` | **Sessions & Daemons** | Multi-thread session switcher (`[T3:<id>]` anchor tags), New Thread creation, and live Start/Stop/Restart controls for `app-shim` (:7420), `hands-mcp` (:7422), and `openai-proxy` (:7421). |
| `console` | **Muse Console** | Streaming chat transcript with role badges, tool-call status cards, inline prompt composer, Turn Send / Cancel controls, and human-handoff status banner. |
| `device` | **Android Device** | Live AVD health card (serial, Mode A/B driver, `com.facebook.aura` `versionCode`, screen state pill), emulator screenshot preview, and 1-click `[Boot AVD]`, `[Save Snapshot]`, `[Install A11y APK]`, `[Open scrcpy]`, `[Inspect Tree]`. |
| `inspector` | **Selectors & A11y** | Live `selectors/com.facebook.aura.yaml` match checks + searchable `UiNode` tree browser. |
| `approvals` | **Approvals & Diff Gate** | Pending mutating permission queue (from T3 Code ACP *or* `hands-mcp` via `/api/permission`) with unified diff / command preview and 1-click `[Allow Once]`, `[Allow Session]`, `[Deny]`. |
| `bridge` | **Bridge & Audit Log** | Workspace root & active worktree config, permission policy (`strict` / `workspace-write` / `full-auto`), secret redaction switch, T3 Code ACP & Muse MCP config snippets, and live timestamped Audit Log. |

---

## Embedded Agent Control API & MCP Server (`127.0.0.1:7430`)

### REST & SSE Endpoints
- `GET /api/health` — app health, version, mode (`gui` / `headless`), bound address
- `GET /api/state` — complete JSON `StudioState` snapshot
- `GET /api/events` — SSE stream (`text/event-stream`) of real-time UI/daemon/session/approval events
- `GET /api/commands` — full Command Palette / MenuBar action catalog
- `POST /api/action` — dispatch any `StudioAction` identically to UI interaction
- `POST /api/permission` — blocking permission broker endpoint (drop-in target for `MUSE_ACP_PERMISSION_URL=http://127.0.0.1:7430/api/permission`)

### Streamable HTTP MCP Endpoint (`POST /mcp`)
Implements JSON-RPC 2.0 (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/read`):
- **Tools (12):** `studio_get_state`, `studio_navigate`, `studio_list_commands`, `studio_invoke_command`, `studio_daemon_control`, `studio_emulator_action`, `studio_session_create`, `studio_session_send`, `studio_session_cancel`, `studio_approvals_list`, `studio_approval_decide`, `studio_bridge_config`
- **Resources (4):** `studio://state`, `studio://audit-log`, `studio://config/t3code-acp`, `studio://config/muse-mcp`

---

## Running & Building

```powershell
# Build
cargo build --manifest-path desktop/Cargo.toml

# Run GUI with embedded API + MCP on 127.0.0.1:7430
cargo run --manifest-path desktop/Cargo.toml -- --dark --api-port 7430

# Run headless API/MCP control plane only (CI or agent-only mode)
cargo run --manifest-path desktop/Cargo.toml -- --headless --api-port 7430

# Capture a Skia/wgpu UI screenshot and exit
cargo run --manifest-path desktop/Cargo.toml -- --dark --screenshot studio.png

# Run Rust + Slint headless UI + MCP/API tests
cargo test --manifest-path desktop/Cargo.toml
```
