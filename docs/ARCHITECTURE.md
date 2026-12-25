# System Architecture — `muse-assistant-with-hands`

This document specifies the complete end-to-end architecture for running Meta's official **Muse** Android application (`com.facebook.aura`) inside an Android emulator and exposing it to **T3 Code** as a full-featured local coding agent with filesystem, search, git, shell, and MCP tool execution.

---

## 1. Design Goals & Non-Goals

### Goals
1. **Official, Untouched App:** Run the genuine Google Play Store release of **Muse from Meta** (`com.facebook.aura`) inside a standard Android emulator without modifying the APK, bypassing attestation, or intercepting encrypted traffic.
2. **First-Class T3 Code UX:** Plug directly into T3 Code via native **Agent Client Protocol (ACP)** so threads, git worktrees (`cwd`), streaming tokens, tool-call cards, unified diffs, cancellation, and interactive permission dialogs all work natively.
3. **True Local Agentic Capability ("Hands"):** Give Muse reliable, workspace-jailed read/edit/write, ripgrep/glob search, scoped shell execution, git operations, and extensible MCP tool access on the host workstation.
4. **Resilient UI Automation:** Decouple the agent runtime from Android UI quirks through a dedicated **App Shim** service with versioned selectors, deterministic completion signals, lossless clipboard extraction, and clean human handoff (`scrcpy`) whenever auth/2FA/Sentinel prompts appear.
5. **Swappable Android Targets:** Talk strictly to an ADB serial (`emulator-5554` or `host:5555`) so the exact same shim works against a local Windows Android SDK AVD, a remote ARM64 Waydroid/Redroid container, or a USB-attached Android device.

### Non-Goals & Compliance Boundaries
- **No TLS MITM / Private API Reverse-Engineering:** We do not patch SSL pinning, spoof Meta private endpoints, or extract/replay opaque auth tokens outside the official app.
- **No Attestation / Play Integrity Spoofing:** Standard Google Play AVDs with user-interactive login are used as-is.
- **No Automated CAPTCHA / Auth / Sentinel Bypass:** Any login screen, 2FA challenge, CAPTCHA, or Meta Sentinel approval modal pauses automation and surfaces the emulator display (`scrcpy`) for explicit human action.

---

## 2. Five-Plane Architecture

```mermaid
flowchart TB
    subgraph Host["Host Workstation (Windows / Linux)"]
        T3["1. T3 Code Control Plane<br/>(Threads, Worktrees, Diffs, Permission UI)"]
        ACP["2. muse-hands-acp (Node/TS stdio)<br/>(ACP JSON-RPC 2.0 + ReAct Tool Loop)"]
        HANDS["3. Hands Local Tool Runtime<br/>(FS, Edit, rg, Git, Shell, MCP Client)"]
        SHIM["4. muse-shim Daemon (HTTP/WS :7420)<br/>(AVD Lifecycle, Screen Mutex, Session Router,<br/>Selector Registry, Payload/Attachment Relay)"]
        SCRCPY["scrcpy On-Demand Viewer<br/>(Human Login / 2FA / Sentinel Approval)"]
    end

    subgraph Emu["5. Android Emulator (AVD / Waydroid)"]
        A11Y["muse-a11y-bridge.apk<br/>(AccessibilityService + Local WS :17420)"]
        MUSE["com.facebook.aura<br/>(Official Meta Muse App)"]
        STORE["/sdcard/Download/muse_bridge/<br/>(Large Diff & Log Attachments)"]
    end

    T3 <-->|"ACP JSON-RPC 2.0 (stdio)"| ACP
    ACP <-->|"In-process tool calls"| HANDS
    ACP <-->|"HTTP + SSE/WS (127.0.0.1:7420)"| SHIM
    SHIM <-->|"adb forward tcp:17420 (Mode B)<br/>or adb uiautomator (Mode A)"| A11Y
    SHIM -.->|"adb push/pull"| STORE
    SHIM -.->|"Surface on WAITING_FOR_HUMAN"| SCRCPY
    A11Y <-->|"Android Accessibility API + Clipboard"| MUSE
    STORE -.->|"Share Intent / Picker"| MUSE
```

### Plane Responsibilities

| Plane | Component | Owns | Does NOT Own |
| :--- | :--- | :--- | :--- |
| **1. Control Plane** | T3 Code | Thread UX, worktree creation, diff rendering, user approval dialogs, provider lifecycle | Android UI, Muse prompt formatting |
| **2. Agent Loop** | `packages/acp-server` | ACP JSON-RPC framing, session-to-Muse-thread binding, system preamble, `<hands_call>` parsing, retry/self-repair loop, step budgets | Direct ADB commands, raw UI coordinates |
| **3. Local Tools** | `packages/hands-runtime` | Path canonicalization & workspace jail, line-ranged file reads, atomic search/replace edits, unified diffs, ripgrep, scoped `shell_run`, git, MCP client bridge | Prompting Muse, ACP transport |
| **4. App Shim** | `packages/app-shim` | Emulator boot/snapshot management, single-flight screen lock, Muse thread switching, selector resolution, streaming delta capture, large-payload delivery, human-handoff detection | Deciding which files to edit or running host shell commands |
| **5. Android Guest** | AVD + `muse-a11y-bridge.apk` + `com.facebook.aura` | Running Meta's official Muse UI, real-time Accessibility event streaming, clipboard paste/copy, screen state detection | Host filesystem access |

---

## 3. End-to-End Turn Sequence

```mermaid
sequenceDiagram
    actor User
    participant T3 as T3 Code
    participant ACP as muse-hands-acp
    participant Hands as Hands Runtime
    participant Shim as muse-shim (:7420)
    participant Muse as Muse App (AVD)

    User->>T3: "Fix the race condition in src/queue.ts"
    T3->>ACP: session/prompt (sessionId, prompt, cwd)

    alt First turn in session
        ACP->>Shim: POST /sessions (sessionId, title)
        Shim->>Muse: Tap "New Chat" & record thread handle
        ACP->>ACP: Prepend Tool Protocol Preamble + repo summary
    end

    loop Agentic ReAct Loop (max N steps)
        ACP->>Shim: POST /sessions/{id}/turn (message + optional attachments)
        Shim->>Muse: Acquire screen mutex -> switch thread -> inject text -> tap Send
        loop While Muse is generating
            Muse-->>Shim: Accessibility text deltas
            Shim-->>ACP: SSE event: turn.delta
            ACP-->>T3: session/update (agent_thought_chunk / agent_message_chunk)
        end
        Shim->>Muse: Confirm idle -> tap Copy -> read clipboard (lossless)
        Shim-->>ACP: SSE event: turn.done (full_markdown)

        ACP->>ACP: Parse <hands_call> blocks
        alt No <hands_call> blocks (Final Answer)
            ACP-->>T3: session/prompt result (stopReason: end_turn)
        else Contains <hands_call> blocks
            ACP-->>T3: session/update (tool_call: pending)
            opt Mutating tool (fs_write, fs_edit, shell_run)
                ACP->>T3: session/request_permission (diff or command preview)
                T3-->>User: Native Approve / Deny prompt
                User-->>T3: Approve
                T3-->>ACP: permission granted
            end
            ACP->>Hands: Execute tool inside workspace jail
            Hands-->>ACP: ToolResult (truncated + diff)
            ACP-->>T3: session/update (tool_call_update: completed + diff)
            ACP->>ACP: Format <hands_result> payload for next Muse turn
        end
    end
```

---

## 4. Concurrency, Multi-Thread Routing & Scaling

An Android emulator exposes a single foreground UI surface. Concurrent T3 Code threads (or background subagents) targeting Muse must therefore be coordinated cleanly:

1. **Single-AVD Multiplexing (Default):**
   - `muse-shim` maintains a **Screen Mutex** and a `Map<t3SessionId, MuseThreadRef>`.
   - Each T3 Code session maps 1:1 to a dedicated Muse conversation thread (tagged in its first message with a short visible anchor like `[T3:s_7f3a]` so the sidebar search/list can re-identify it deterministically even across app restarts).
   - Turns from multiple T3 Code sessions serialize cleanly at the screen mutex; `muse-shim` switches to the target thread via the sidebar if `activeThreadId !== requestedThreadId`.
2. **Multi-AVD Worker Pool (Scale-Out):**
   - `muse-shim` supports a configured pool of ADB serials (`emulator-5554`, `emulator-5556`, or remote `spark-waydroid:5555`).
   - Idle sessions stick to an affinity worker, or route to any free worker once Muse cloud-syncs the conversation list across devices signed into the same account.

---

## 5. Latency Budget & Bottlenecks

Unlike a direct HTTP LLM API, every tool round-trip traverses the Android UI bridge. Keeping tool rounds lean is critical:

| Operation | Mode A (Pure ADB) | Mode B (`muse-a11y-bridge.apk`) | Mitigation |
| :--- | :---: | :---: | :--- |
| Thread check / switch | 600–1500 ms | 80–250 ms | Keep active thread pinned; skip sidebar when unchanged |
| Prompt paste + Send | 300–700 ms | 30–80 ms | Clipboard + `ACTION_PASTE` (never `adb shell input text`) |
| Muse cloud generation | 2–30 s | 2–30 s | Stream live deltas to T3 Code so UI feels responsive |
| Completion detection | 800–1500 ms | 400–600 ms | Multi-signal check (Stop btn gone + Copy btn visible + debounce) |
| Lossless text capture | 400–800 ms | 40–100 ms | Native Copy button -> AccessibilityService clipboard read |
| **Overhead per tool round** | **~2.5–4.5 s** | **~0.6–1.0 s** | **Batch multiple `<hands_call>` blocks per turn** |

**Key Design Optimization — Multi-Call Batching:** The `<hands_call>` protocol explicitly encourages Muse to emit *multiple* independent read/search calls in a single reply (e.g., `fs_grep` + two `fs_read` calls together). `hands-runtime` executes them in parallel on the host and returns all `<hands_result>` blocks in a single Muse turn, cutting UI round-trips by 3–5×.

---

## 6. Failure Modes & Recovery Matrix

| Failure Mode | Detection | Recovery Strategy |
| :--- | :--- | :--- |
| Muse app crashes / ANR / backgrounded | Foreground package != `com.facebook.aura` | Relaunch via `monkey`/`am start`, re-select thread by `[T3:<id>]` tag |
| Meta app update changes UI resource IDs | Required selector missing in tree | Match fallback chain (resource-id -> content-desc -> role+bounds); fail fast with `SELECTOR_DRIFT` error + dump tree for `muse-shim calibrate` |
| Login expired / 2FA / CAPTCHA / Sentinel modal | Known activity/text signature detected | Transition turn to `WAITING_FOR_HUMAN`, notify T3 Code, open `scrcpy`, poll until resolved |
| Composer text limit exceeded (>8–16 KB) | Payload byte length > threshold | Automatically spill payload into `/sdcard/Download/muse_bridge/turn_N.txt` and deliver as attachment (or aggressively truncate + reference temp file via `fs_read`) |
| Muse forgets `<hands_call>` format or emits invalid JSON | Parser fails or unknown tool name | Send compact `<hands_error>` repair turn (up to 2 automatic retries before surfacing error) |
| Muse tries to edit files inside its own cloud VM | Heuristic check or user correction | System preamble explicitly separates "Local Workstation (`<hands_call>`)" from "Muse Cloud Sandbox" |
| T3 Code user hits Cancel mid-turn | ACP `session/cancel` | Kill running local child process AND call `POST /sessions/{id}/cancel` to tap Muse's Stop button |

---

## 7. Security & Trust Boundaries

- **Workspace Jail:** Every filesystem tool resolves `path.resolve(workspaceRoot, inputPath)` and verifies `fs.realpathSync` remains strictly inside `workspaceRoot` (preventing `../` and symlink escapes).
- **Least-Privilege Permissions:** Configurable policy profiles (`strict`, `workspace-write`, `full-auto`). Default `strict` auto-allows read-only tools and forces ACP `session/request_permission` for every file edit, write, deletion, or shell command.
- **Local-Only Binding:** `muse-shim` binds strictly to `127.0.0.1` with a per-launch bearer token; `muse-a11y-bridge` binds to `127.0.0.1:17420` inside the emulator and is reachable only via host `adb forward`.
- **No Credential Exfiltration:** Host `.env` / SSH / cloud credentials are never injected into Muse prompts; optional secret-redaction filter scrubs high-entropy tokens (`ghp_`, `sk-`, `AKIA`, PEM blocks) from `<hands_result>` before sending text to Meta's cloud app.
