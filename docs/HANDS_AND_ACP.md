# Hands Runtime, Tool Wire Protocol & T3 Code ACP Integration

This document specifies how `packages/acp-server` and `packages/hands-runtime` turn Muse's plain chat interface into a strict, permission-gated coding agent inside **T3 Code**.

---

## 1. The `<hands_call>` Wire Protocol

Because Muse is driven through its official chat UI rather than a raw OpenAI/Anthropic `tools` parameter, we establish a compact, deterministic XML-framed JSON protocol in the **Session Preamble** sent on Turn 1 of every new Muse thread.

### Disambiguating Muse's Cloud VM vs. Your Local Workstation
Meta's Muse includes its own cloud VM/sandbox for general tasks. The preamble explicitly defines the boundary:
- **Local Workstation (`<hands_call>`):** ALL repository reads, searches, code edits, file creation, git commands, builds, and tests MUST go through `<hands_call>`. Never write repo edits into Muse's cloud VM.
- **Muse Native Capabilities:** Muse may still use its own web search/reasoning when asked to research external docs, then apply findings locally via `<hands_call>`.

### Assistant Tool Call Format (Muse -> Host)
Muse may emit brief reasoning text followed by one or more `<hands_call>` blocks and then **must end its message immediately**:

```xml
Let me inspect the queue implementation and its tests first.

<hands_call id="c1">
{"tool": "fs_grep", "args": {"pattern": "enqueue", "glob": "src/**/*.ts"}}
</hands_call>
<hands_call id="c2">
{"tool": "fs_read", "args": {"path": "src/queue.ts", "start_line": 1, "end_line": 140}}
</hands_call>
```

### Host Tool Result Format (Host -> Muse)
`packages/hands-runtime` executes independent read-only calls concurrently (and mutating calls sequentially after permission approval), budgets output size, scrubs secrets, and sends back a single consolidated user turn:

```xml
<hands_result id="c1" status="ok">
src/queue.ts:42:  async enqueue(item: Job): Promise<void> {
src/queue.test.ts:18:  await q.enqueue({ id: 'a' });
</hands_result>
<hands_result id="c2" status="ok" lines="1-140" total_lines="182">
   1 | export class AsyncQueue {
...
</hands_result>
```

### Parser Resilience & Self-Repair
Mobile chat responses occasionally wrap XML in triple backticks or emit trailing prose. The parser in `packages/acp-server`:
1. Strips accidental outer markdown fences around `<hands_call>` blocks.
2. Validates every JSON body against the tool's **Zod schema**.
3. If JSON or arguments are malformed, returns `<hands_error id="...">Invalid args: ...</hands_error>` to Muse automatically (up to 2 self-repair rounds) so the loop recovers without user intervention.
4. Enforces `max_tool_rounds` (default `25`) and `max_result_chars` (default `12,000` per turn, with head+tail truncation and line-range hints so Muse can request specific lines cleanly).

---

## 2. The "Hands" Local Tool Catalog (`packages/hands-runtime`)

All tools run inside the T3 Code session's `cwd` (automatically honoring isolated git worktrees!).

| Tool | Mutating? | Permission Default | Purpose |
| :--- | :---: | :--- | :--- |
| `fs_read` | No | Auto-allow | Read file with `start_line` / `end_line` (numbered lines, binary guard). |
| `fs_list` | No | Auto-allow | Directory listing with depth limit and `.gitignore` respect. |
| `fs_glob` | No | Auto-allow | Fast glob file discovery inside workspace. |
| `fs_grep` | No | Auto-allow | `rg` (ripgrep) regex search with file/line/context output. |
| `fs_edit` | **Yes** | **Ask via ACP** | Exact unique search/replace (or multi-hunk edit); computes unified diff preview before writing atomically. |
| `fs_write` | **Yes** | **Ask via ACP** | Create or overwrite a file inside workspace; computes diff preview. |
| `fs_delete` | **Yes** | **Ask via ACP** | Remove a workspace file (refuses `.git/` and workspace root). |
| `shell_run` | **Yes** | **Ask via ACP** | Scoped command execution (`pwsh` / `bash`) with `cwd`, timeout, non-interactive env, and bounded stdout/stderr. |
| `git_status` / `git_diff` / `git_log` | No | Auto-allow | Read-only repo inspection. |
| `mcp__<server>__<tool>` | Per-tool | Configurable | Dynamically bridged from any local MCP servers configured in `muse-hands.config.json`. |

### Security Controls
1. **Strict Workspace Jail:** Every path is resolved via `path.resolve(cwd, relPath)` and verified via realpath containment inside `cwd` (blocking `../` traversal and symlinks pointing outside the repo).
2. **Secret Redaction Filter (Optional, On by Default):** Before `<hands_result>` leaves the workstation for Meta's cloud app, regex/entropy scrubbers redact common secrets (`AKIA...`, `ghp_...`, `sk-...`, `-----BEGIN PRIVATE KEY-----`) and replace them with `[REDACTED_SECRET]` (with an override allowlist if needed).
3. **ACP Native Approvals:** Every mutating tool emits a unified diff or exact shell command through ACP `session/request_permission`, letting T3 Code render its native **Allow once / Allow for session / Deny** prompt.

---

## 3. T3 Code Integration via Native ACP (`packages/acp-server`)

T3 Code supports local **Agent Client Protocol (ACP)** servers over `stdio` JSON-RPC 2.0 (`Settings → Providers → Add provider → Local ACP`).

### ACP Method Mapping

| ACP Method | Direction | `muse-hands-acp` Behavior |
| :--- | :--- | :--- |
| `initialize` | T3 -> Agent | Negotiates ACP protocol version; advertises streaming updates, tool calls, diffs, cancellation, and permission callbacks; verifies `muse-shim /health` (auto-starting shim daemon if configured). |
| `session/new` | T3 -> Agent | Captures `cwd` (worktree root), creates a workspace-jailed `HandsRuntime`, and calls `POST /sessions` on `muse-shim` to open a dedicated Muse thread. |
| `session/prompt` | T3 -> Agent | Runs the ReAct loop: sends user prompt (with preamble on Turn 1) to `muse-shim`, parses `<hands_call>`, executes approved tools, feeds `<hands_result>` back until Muse returns a final answer. |
| `session/update` | Agent -> T3 | Streams live Muse text chunks (`agent_message_chunk`), tool call cards (`tool_call`), diff previews (`tool_call_update`), and human-required notices (`WAITING_FOR_HUMAN` -> `scrcpy` opened). |
| `session/request_permission` | Agent -> T3 | Blocks mutating tool execution until the user approves/denies in T3 Code. |
| `session/cancel` | T3 -> Agent | Kills any active `shell_run` child process and sends `POST /sessions/:id/cancel` to tap Stop in Muse. |

### Example T3 Code Local ACP Provider Config

Once built, register `muse-hands-acp` as a local ACP command provider in T3 Code (`Settings → Providers → Add provider → Local ACP`):

```json
{
  "name": "Meta Muse (with Hands)",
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

### Optional Secondary Path: `packages/openai-proxy`
For tools that speak OpenAI's REST API instead of ACP (e.g., OpenCode, auxiliary text generators, or custom scripts), `packages/openai-proxy` exposes:
- `POST http://127.0.0.1:7421/v1/chat/completions`
- Translates incoming OpenAI `tools` JSON schemas into `<hands_call>` instructions and converts Muse's `<hands_call>` responses back into standard OpenAI `choices[0].message.tool_calls` (with SSE `text/event-stream` support).
