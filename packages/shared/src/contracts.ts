/**
 * Shared protocol & domain contracts across all packages and the Kotlin Android bridge:
 *  - @muse-hands/app-shim
 *  - @muse-hands/hands-runtime
 *  - @muse-hands/hands-mcp
 *  - @muse-hands/acp-server
 *  - @muse-hands/openai-proxy
 *  - android/muse-a11y-bridge
 */

export type DriverMode = 'adb-uiautomator' | 'a11y-bridge';

export type ScreenState =
  | 'READY'
  | 'APP_NOT_FOREGROUND'
  | 'LOGIN_REQUIRED'
  | 'SENTINEL_PENDING'
  | 'SELECTOR_DRIFT'
  | 'EMULATOR_OFFLINE';

export interface ShimHealth {
  ok: boolean;
  serial: string;
  driverMode: DriverMode;
  packageName: 'com.facebook.aura';
  appVersionCode: number | null;
  screenState: ScreenState;
  activeSessionId: string | null;
  queueDepth: number;
}

export interface CreateSessionRequest {
  sessionId: string;
  title?: string;
}

export interface CreateSessionResponse {
  sessionId: string;
  museAnchorTag: string; // e.g. "[T3:s_7f3a]"
  createdAt: string;
}

export interface TurnAttachment {
  localPath: string;
  mimeType: string;
  displayName?: string;
}

export interface SubmitTurnRequest {
  text: string;
  attachments?: TurnAttachment[];
  timeoutMs?: number;
}

export interface CapturedVoiceClip {
  /** Absolute local workstation path (forward slashes normalized for Markdown). */
  filePath: string;
  /** MIME type, e.g. 'audio/mp4'. */
  mimeType: string;
  /** Displayed duration label from Muse UI, e.g. '0:30'. */
  durationLabel?: string;
  /** Duration in seconds (parsed from UI or probed). */
  durationSec?: number;
}

export type TurnStreamEvent =
  | { type: 'turn.queued'; position: number }
  | { type: 'turn.started'; turnId: string }
  | { type: 'turn.delta'; textDelta: string; snapshotChars: number }
  | { type: 'turn.status'; message: string }
  | {
      type: 'turn.human_required';
      reason: 'LOGIN_REQUIRED' | 'SENTINEL_PENDING';
      message: string;
      scrcpyLaunched: boolean;
    }
  | {
      type: 'turn.done';
      turnId: string;
      fullMarkdown: string;
      captureMethod: 'clipboard_copy' | 'a11y_tree';
      durationMs: number;
      voiceClips?: CapturedVoiceClip[];
    }
  | { type: 'turn.error'; code: string; message: string; retryable: boolean };

/** Structured tool call emitted by Muse inside <hands_call id="...">...</hands_call> */
export interface HandsToolCall {
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

/** Tool result sent back to Muse inside <hands_result id="..." status="..."> */
export interface HandsToolResult {
  id: string;
  tool: string;
  status: 'ok' | 'denied' | 'error';
  output: string;
  unifiedDiff?: string;
  truncated?: boolean;
}

export type PermissionPolicy = 'strict' | 'workspace-write' | 'full-auto';

export type PermissionDecision = 'allow_once' | 'allow_session' | 'deny';

export interface PermissionRequestPayload {
  call: HandsToolCall;
  summary: string;
  unifiedDiff?: string;
  commandPreview?: string;
  sessionId?: string;
}

export interface PermissionResponsePayload {
  decision: PermissionDecision;
  reason?: string;
}

/**
 * Shared UI tree schema produced by BOTH Mode A (uiautomator XML parser)
 * and Mode B (Kotlin MuseBridgeAccessibilityService JSON serializer).
 */
export interface UiBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface UiNode {
  id: string;
  className: string;
  resourceId?: string;
  text?: string;
  contentDesc?: string;
  clickable: boolean;
  editable: boolean;
  scrollable: boolean;
  bounds: UiBounds;
  children: UiNode[];
}

export interface SelectorPredicate {
  resourceId?: string;
  className?: string;
  contentDescRegex?: string;
  textRegex?: string;
  clickable?: boolean;
  editable?: boolean;
  region?: 'top_20' | 'bottom_25' | 'any';
  pick?: 'first' | 'last';
}

export type SelectorChain = SelectorPredicate[];

/**
 * JSON-RPC 2.0 wire messages between packages/app-shim (A11yBridgeDriver)
 * and android/muse-a11y-bridge (LocalWsServer on 127.0.0.1:17420).
 */
export type A11yBridgeMethod =
  | 'ping'
  | 'screen.state'
  | 'tree.snapshot'
  | 'node.action'
  | 'clipboard.set'
  | 'clipboard.get'
  | 'stream.subscribe'
  | 'stream.unsubscribe';

export interface JsonRpcRequest<P = Record<string, unknown>> {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: P;
}

export interface JsonRpcNotification<P = Record<string, unknown>> {
  jsonrpc: '2.0';
  method: string;
  params?: P;
}

export interface JsonRpcResponse<R = unknown> {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: R;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/** Workspace snapshot bundle returned by workspace_pull_bundle */
export interface WorkspaceBundleFile {
  path: string;
  encoding: 'utf8' | 'base64';
  content: string;
  sizeBytes: number;
}

export interface WorkspaceBundle {
  workspaceRootName: string;
  gitHead?: string;
  gitBranch?: string;
  createdAt: string;
  fileCount: number;
  totalBytes: number;
  skippedFiles: string[];
  files: WorkspaceBundleFile[];
}

/**
 * Parse <hands_call id="...">JSON</hands_call> blocks cleanly across both
 * packages/acp-server and packages/openai-proxy.
 */
export interface ParsedHandsOutput {
  prose: string;
  calls: HandsToolCall[];
  errors: Array<{ id?: string; raw: string; reason: string }>;
}

const HANDS_CALL_REGEX =
  /(?:```(?:xml|json)?\s*\r?\n)?<hands_call\b([^>]*)>([\s\S]*?)<\/hands_call>(?:\r?\n```)?/gi;

export function parseHandsCalls(markdown: string): ParsedHandsOutput {
  const calls: HandsToolCall[] = [];
  const errors: Array<{ id?: string; raw: string; reason: string }> = [];
  let prose = markdown;
  let autoIndex = 1;

  const matches = [...markdown.matchAll(HANDS_CALL_REGEX)];
  for (const m of matches) {
    const full = m[0];
    const attrs = m[1] ?? '';
    const inner = (m[2] ?? '').trim();
    const idMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const id = idMatch ? idMatch[1] : `c${autoIndex++}`;

    prose = prose.replace(full, '').trim();

    const cleanedInner = inner
      .replace(/^```(?:json)?\s*\r?\n?/i, '')
      .replace(/\r?\n?```\s*$/i, '')
      .trim();

    try {
      const parsed = JSON.parse(cleanedInner) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push({ id, raw: inner, reason: 'Tool payload must be a JSON object' });
        continue;
      }
      const record = parsed as Record<string, unknown>;
      if (typeof record.tool !== 'string' || !record.tool.trim()) {
        errors.push({ id, raw: inner, reason: 'Missing required string field "tool"' });
        continue;
      }
      const args =
        record.args && typeof record.args === 'object' && !Array.isArray(record.args)
          ? (record.args as Record<string, unknown>)
          : {};
      calls.push({ id, tool: record.tool.trim(), args });
    } catch (err) {
      errors.push({
        id,
        raw: inner,
        reason: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return { prose: prose.trim(), calls, errors };
}

export function formatHandsResults(results: HandsToolResult[]): string {
  return results
    .map((r) => {
      const attrs = [`id="${r.id}"`, `tool="${r.tool}"`, `status="${r.status}"`];
      if (r.truncated) attrs.push('truncated="true"');
      return `<hands_result ${attrs.join(' ')}>\n${r.output}\n</hands_result>`;
    })
    .join('\n\n');
}

export function formatHandsErrors(
  errors: Array<{ id?: string; raw: string; reason: string }>,
): string {
  return errors
    .map((e, i) => {
      const id = e.id ?? `err_${i + 1}`;
      return `<hands_error id="${id}">\n${e.reason}\nPlease re-emit valid JSON inside <hands_call id="${id}">{"tool": "...", "args": {...}}</hands_call>.\n</hands_error>`;
    })
    .join('\n\n');
}

export function makeAnchorTag(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'sess';
  return `[T3:${safe}]`;
}
