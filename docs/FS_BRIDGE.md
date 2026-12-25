# Filesystem Bridge — Muse Cloud VM ↔ Local Workstation (`packages/hands-mcp`)

Meta's official **Muse** app provisions a persistent Linux microVM (Cloud Hypervisor + `systemd-nspawn`, ~2 vCPU, 8 GB RAM, 150 GB storage) per user and supports **Custom Connectors** backed by authenticated **Streamable HTTP MCP** endpoints.

Because Meta's **Sentinel** egress policy restricts raw outbound SSH and embedded Git credentials inside the microVM, `muse-assistant-with-hands` bridges filesystems cleanly through **three sanctioned tiers** behind a single workspace-jailed `HandsRuntime`.

---

## Tier 1 (Primary): Local `hands-mcp` Custom Connector (Streamable HTTP MCP + OAuth)

Run `packages/hands-mcp` on `127.0.0.1:7422`, publish it through a private authenticated HTTPS tunnel (**Cloudflare Tunnel + Access/OAuth** or **Tailscale Funnel + Bearer/OAuth**), and register the URL once as a **Custom Connector** in Muse.

```text
Muse Cloud Agent / VM
   │  Streamable HTTP MCP (HTTPS + OAuth/Bearer, Sentinel-compliant)
   ▼
Cloudflare Tunnel / Tailscale Funnel
   ▼
packages/hands-mcp (127.0.0.1:7422)
   ├──► packages/hands-runtime      (Workspace-jailed FS, grep, git, shell, bundle/patch)
   └──► packages/acp-server IPC     (Pauses mutating calls -> T3 Code session/request_permission)
```

### Two Modes Through the Same Connector

1. **Direct Local Hands (Zero File Sync):**
   - Muse calls `fs_read`, `fs_edit`, `fs_write`, `fs_grep`, `git_status`, `git_diff`, `shell_run` natively as MCP tools against your active T3 Code worktree.
   - Eliminates per-tool Android UI round-trips: `muse-shim` sends **1 prompt** into the emulator and captures **1 final reply**, while all tool calls run directly over HTTPS.
   - Any mutating tool pauses inside `hands-mcp`, POSTs a permission request to the active `muse-hands-acp` local IPC broker (`127.0.0.1:7423`), waits for T3 Code's native `session/request_permission` decision, and executes atomically only if approved.

2. **VM-Native Snapshot + Patch (`workspace_pull_bundle` / `workspace_push_patch`):**
   - When Muse should leverage its own 150 GB Linux cloud VM (`bash`, `python`, `rg`, builds):
     - **`workspace_pull_bundle`**: Packages tracked + dirty non-ignored files from the local worktree (filtering `.git/`, `node_modules/`, `.env*`, private keys, and high-entropy secrets) into a compact base64-encoded tar/JSON manifest or signed bundle so Muse can unpack it into `/workspace/<repo>` inside its VM.
     - **`workspace_push_patch`**: Accepts a unified `git diff` generated inside Muse's VM, verifies path containment inside `workspaceRoot`, shows the unified diff in T3 Code's approval dialog via ACP `session/request_permission`, and applies it atomically to the local worktree.

---

## Tier 2 (Zero-Tunnel Fallback): App Shim Attachment Relay (`adb push` / `adb pull`)

When no inbound HTTPS tunnel is configured:
- **Host → Muse VM:** `muse-shim` archives requested workspace slices into `/sdcard/Download/muse_bridge/ctx_<turn>.tar.gz` via `adb push` and delivers them via Muse's attachment picker.
- **Muse VM → Host:** Muse outputs a downloadable `changes.patch` file card in chat → `muse-shim` taps Download → `adb pull` retrieves the patch → `hands-runtime` previews and applies it locally after T3 Code approval.

---

## Tier 3: Pure Chat `<hands_call>` Envelopes

Works 100% locally with zero connectors and zero attachments: `packages/acp-server` drives Muse through `<hands_call>` / `<hands_result>` text blocks over the Android App Shim, batching read-only calls to minimize UI round-trips.

---

## Security & Sync Invariants

- **No Live FUSE / Blind Overwrites:** Every remote VM change enters your workstation as an inspected, workspace-jailed `fs_edit` / `fs_write` or atomic unified patch (`workspace_push_patch`).
- **Secret Scrubbing Before Cloud Egress:** `.env*`, SSH/PEM keys, and token patterns (`AKIA`, `ghp_`, `sk-`) are excluded from bundles and redacted from tool output by default (`MUSE_REDACT_SECRETS=1`).
- **Session-Scoped Active Worktree:** `muse-hands-acp` notifies `hands-mcp` of the active session's `cwd` so T3 Code git worktrees are always isolated cleanly.
