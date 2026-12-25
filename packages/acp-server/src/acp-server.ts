import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import {
  makeAnchorTag,
  type HandsToolCall,
  type HandsToolResult,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type PermissionDecision,
  type PermissionPolicy,
  type PermissionRequestPayload,
  type PermissionResponsePayload,
  type TurnAttachment,
} from '@muse-hands/shared';
import {
  createHandsRuntime,
  type HandsRuntime,
  type HandsRuntimeOptions,
  type PermissionRequest,
} from '@muse-hands/hands-runtime';
import {
  AgentLoop,
  DEFAULT_MAX_PROMPT_CHARS_INLINE,
  DEFAULT_MAX_REPAIR_RETRIES,
  DEFAULT_MAX_TOOL_ROUNDS,
  type StopReason,
} from './loop.js';
import {
  PermissionBrokerServer,
  type PermissionBrokerAddress,
} from './permission-broker.js';
import {
  closeMcpTools,
  connectMcpServers,
  parseMcpServersParam,
  wrapRuntimeWithMcpTools,
  type ConnectedMcpToolEntry,
} from './mcp-client.js';
import { ShimClient, type ShimClientLike } from './shim-client.js';

export interface AcpServerOptions {
  input: Readable;
  output: Writable;
  shimBaseUrl: string;
  shimBearerToken?: string;
  shimClient?: ShimClientLike;
  runtimeFactory?: (options: HandsRuntimeOptions) => HandsRuntime;
  policy?: PermissionPolicy;
  redactSecrets?: boolean;
  maxToolRounds?: number;
  maxRepairRetries?: number;
  maxPromptCharsInline?: number;
  permissionBrokerHost?: string;
  permissionBrokerPort?: number;
  permissionBrokerToken?: string;
  checkShimHealthOnInit?: boolean;
  logger?: (message: string) => void;
}

interface SessionEntry {
  sessionId: string;
  museSessionId: string;
  cwd: string;
  museAnchorTag: string;
  runtime: HandsRuntime;
  mcpTools: Map<string, ConnectedMcpToolEntry>;
  loop: AgentLoop;
  activeTurnController: AbortController | null;
}

interface PendingRpcRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

type AcpToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other';

function inferToolKind(toolName: string): AcpToolKind {
  if (toolName === 'fs_read' || toolName === 'fs_list') return 'read';
  if (toolName === 'fs_glob' || toolName === 'fs_grep') return 'search';
  if (toolName === 'fs_edit' || toolName === 'fs_write' || toolName === 'workspace_push_patch') {
    return 'edit';
  }
  if (toolName === 'fs_delete') return 'delete';
  if (toolName === 'shell_run') return 'execute';
  if (toolName.startsWith('git_')) return 'read';
  return 'other';
}

function summarizeToolTitle(call: HandsToolCall): string {
  const pathArg = typeof call.args.path === 'string' ? call.args.path : undefined;
  const cmdArg = typeof call.args.command === 'string' ? call.args.command : undefined;
  const patArg = typeof call.args.pattern === 'string' ? call.args.pattern : undefined;
  if (pathArg) return `${call.tool}: ${pathArg}`;
  if (cmdArg) return `${call.tool}: ${cmdArg.slice(0, 60)}`;
  if (patArg) return `${call.tool}: ${patArg}`;
  return call.tool;
}

function inferImageMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  return 'image/jpeg';
}

function extensionForImageMime(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  return '.jpg';
}

function parseFileUriToLocalPath(uri: string): string | null {
  const trimmed = uri.trim();
  if (/^file:\/\//i.test(trimmed)) {
    try {
      let p = decodeURIComponent(new URL(trimmed).pathname);
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
      return p;
    } catch {
      return null;
    }
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('/')) {
    return trimmed;
  }
  return null;
}

export interface ExtractedPromptPayload {
  text: string;
  attachments: TurnAttachment[];
  tempFiles: string[];
}

export function extractPromptPayload(prompt: unknown): ExtractedPromptPayload {
  const attachments: TurnAttachment[] = [];
  const tempFiles: string[] = [];
  const seenPaths = new Set<string>();
  const seenHashes = new Set<string>();

  const hashFileBestEffort = (filePath: string): string | null => {
    try {
      const buf = fs.readFileSync(filePath);
      return crypto.createHash('sha256').update(buf).digest('hex');
    } catch {
      return null;
    }
  };

  const addFileAttachment = (att: TurnAttachment): boolean => {
    const key = path.resolve(att.localPath).toLowerCase();
    if (seenPaths.has(key)) return false;
    const digest = hashFileBestEffort(att.localPath);
    if (digest && seenHashes.has(digest)) return false;
    seenPaths.add(key);
    if (digest) seenHashes.add(digest);
    attachments.push(att);
    return true;
  };

  const parts: string[] = [];
  const pendingBase64Images: Array<{ mimeType: string; data: string }> = [];

  if (typeof prompt === 'string') {
    parts.push(prompt);
  } else if (Array.isArray(prompt)) {
    for (const block of prompt) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object' && !Array.isArray(block)) {
        const rec = block as Record<string, unknown>;
        if (rec.type === 'image') {
          const mimeType =
            typeof rec.mimeType === 'string' && rec.mimeType.trim()
              ? rec.mimeType.trim()
              : 'image/jpeg';
          const uriPath =
            typeof rec.uri === 'string' ? parseFileUriToLocalPath(rec.uri) : null;
          if (uriPath && fs.existsSync(uriPath)) {
            addFileAttachment({
              localPath: uriPath,
              mimeType,
              displayName: path.basename(uriPath),
            });
          } else if (typeof rec.data === 'string' && rec.data.length > 0) {
            pendingBase64Images.push({ mimeType, data: rec.data });
          }
        } else if (typeof rec.text === 'string') {
          parts.push(rec.text);
        } else if (rec.type === 'resource' && rec.resource && typeof rec.resource === 'object') {
          const res = rec.resource as Record<string, unknown>;
          if (typeof res.text === 'string') parts.push(res.text);
          if (
            typeof res.mimeType === 'string' &&
            res.mimeType.toLowerCase().startsWith('image/') &&
            typeof res.uri === 'string'
          ) {
            const localPath = parseFileUriToLocalPath(res.uri);
            if (localPath && fs.existsSync(localPath)) {
              addFileAttachment({
                localPath,
                mimeType: res.mimeType,
                displayName: path.basename(localPath),
              });
            }
          }
        }
      }
    }
  }

  const text = parts.join('\n');

  // Prefer existing saved files referenced by T3 Code (`[Attached image "..." is saved at: <path>]`)
  // before writing base64 temp files, so identical image bytes are deduplicated without extra disk I/O.
  const textAttRe = /\[Attached image\s+"([^"]+)"\s+is saved at:\s*([^\]]+)\]/gi;
  let m: RegExpExecArray | null;
  while ((m = textAttRe.exec(text)) !== null) {
    const displayName = (m[1] ?? '').trim();
    const candidatePath = (m[2] ?? '').trim();
    if (candidatePath && fs.existsSync(candidatePath)) {
      addFileAttachment({
        localPath: candidatePath,
        mimeType: inferImageMimeType(candidatePath),
        displayName: displayName || path.basename(candidatePath),
      });
    }
  }

  for (const img of pendingBase64Images) {
    try {
      const rawB64 = img.data.replace(/^data:[^;]+;base64,/i, '');
      const buf = Buffer.from(rawB64, 'base64');
      const digest = crypto.createHash('sha256').update(buf).digest('hex');
      if (seenHashes.has(digest)) continue;
      const dir = path.join(os.tmpdir(), 'muse-acp-attachments');
      fs.mkdirSync(dir, { recursive: true });
      const ext = extensionForImageMime(img.mimeType);
      const name = `acp_${Date.now()}_${crypto.randomUUID().slice(0, 8)}${ext}`;
      const tempPath = path.join(dir, name);
      fs.writeFileSync(tempPath, buf);
      tempFiles.push(tempPath);
      seenHashes.add(digest);
      seenPaths.add(path.resolve(tempPath).toLowerCase());
      attachments.push({
        localPath: tempPath,
        mimeType: img.mimeType,
        displayName: name,
      });
    } catch {
      // Ignore temp write errors
    }
  }

  return { text, attachments, tempFiles };
}

function parsePermissionDecision(response: unknown): PermissionResponsePayload {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return { decision: 'deny', reason: 'Empty permission response from client' };
  }
  const rec = response as Record<string, unknown>;

  // Direct decision shape (useful for simplified clients/tests).
  if (rec.decision === 'allow_once' || rec.decision === 'allow_session' || rec.decision === 'deny') {
    return {
      decision: rec.decision,
      reason: typeof rec.reason === 'string' ? rec.reason : undefined,
    };
  }

  // Standard ACP RequestPermissionResponse shape: { outcome: { outcome: 'selected', optionId } | { outcome: 'cancelled' } }.
  const outcome = rec.outcome;
  if (outcome && typeof outcome === 'object' && !Array.isArray(outcome)) {
    const outRec = outcome as Record<string, unknown>;
    if (outRec.outcome === 'cancelled') {
      return { decision: 'deny', reason: 'Cancelled by user' };
    }
    if (outRec.outcome === 'selected' && typeof outRec.optionId === 'string') {
      const id = outRec.optionId;
      if (id === 'allow_once') return { decision: 'allow_once' };
      if (id === 'allow_session' || id === 'allow_always') return { decision: 'allow_session' };
      return { decision: 'deny', reason: 'Denied by user' };
    }
  }

  return { decision: 'deny', reason: 'Unrecognized permission response' };
}

function buildToolCallContent(
  call: HandsToolCall,
  result?: HandsToolResult,
  commandPreview?: string,
  unifiedDiff?: string,
): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown>> = [];
  const diff = unifiedDiff ?? result?.unifiedDiff;
  if (diff) {
    content.push({
      type: 'content',
      content: { type: 'text', text: diff },
    });
  } else if (commandPreview) {
    content.push({
      type: 'content',
      content: { type: 'text', text: `$ ${commandPreview}` },
    });
  }
  if (result && result.output && !diff) {
    content.push({
      type: 'content',
      content: { type: 'text', text: result.output },
    });
  } else if (result && result.output && diff && result.status !== 'ok') {
    content.push({
      type: 'content',
      content: { type: 'text', text: result.output },
    });
  }
  if (!result && content.length === 0 && typeof call.args.path === 'string') {
    content.push({
      type: 'content',
      content: { type: 'text', text: call.args.path },
    });
  }
  return content;
}

/**
 * Newline-delimited JSON-RPC 2.0 ACP (Agent Client Protocol) server over arbitrary
 * Readable/Writable streams (stdin/stdout in CLI, PassThrough streams in tests).
 */
export class AcpServer {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly shimBaseUrl: string;
  private readonly shimClient: ShimClientLike;
  private readonly runtimeFactory: (options: HandsRuntimeOptions) => HandsRuntime;
  private readonly policy: PermissionPolicy;
  private readonly redactSecrets: boolean;
  private readonly maxToolRounds: number;
  private readonly maxRepairRetries: number;
  private readonly maxPromptCharsInline: number;
  private readonly permissionBrokerHost?: string;
  private readonly permissionBrokerPort?: number;
  private readonly permissionBrokerToken?: string;
  private readonly checkShimHealthOnInit: boolean;
  private readonly logger: (message: string) => void;

  private readonly sessions = new Map<string, SessionEntry>();
  private readonly pendingRequests = new Map<number, PendingRpcRequest>();
  private activeSessionId: string | null = null;
  private nextRequestId = 1;
  private rl: readline.Interface | null = null;
  private permissionBroker: PermissionBrokerServer | null = null;
  private closed = false;

  constructor(options: AcpServerOptions) {
    this.input = options.input;
    this.output = options.output;
    this.shimBaseUrl = options.shimBaseUrl;
    this.shimClient =
      options.shimClient ??
      new ShimClient({
        baseUrl: options.shimBaseUrl,
        bearerToken: options.shimBearerToken,
      });
    this.runtimeFactory = options.runtimeFactory ?? createHandsRuntime;
    this.policy = options.policy ?? 'strict';
    this.redactSecrets = options.redactSecrets ?? true;
    this.maxToolRounds = options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
    this.maxRepairRetries = options.maxRepairRetries ?? DEFAULT_MAX_REPAIR_RETRIES;
    this.maxPromptCharsInline =
      options.maxPromptCharsInline ?? DEFAULT_MAX_PROMPT_CHARS_INLINE;
    this.permissionBrokerHost = options.permissionBrokerHost;
    this.permissionBrokerPort = options.permissionBrokerPort;
    this.permissionBrokerToken = options.permissionBrokerToken;
    this.checkShimHealthOnInit = options.checkShimHealthOnInit ?? false;
    this.logger = options.logger ?? (() => {});
  }

  permissionBrokerAddress(): PermissionBrokerAddress | null {
    return this.permissionBroker?.address() ?? null;
  }

  async start(): Promise<void> {
    if (this.rl) return;

    if (this.permissionBrokerPort !== undefined) {
      await this.startPermissionBroker(
        this.permissionBrokerPort,
        this.permissionBrokerHost,
        this.permissionBrokerToken,
      );
    }

    const rl = readline.createInterface({
      input: this.input,
      crlfDelay: Infinity,
      terminal: false,
    });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void this.handleLine(trimmed);
    });

    rl.on('close', () => {
      void this.close();
    });
  }

  async startPermissionBroker(
    port = 7423,
    host = '127.0.0.1',
    authToken?: string,
  ): Promise<PermissionBrokerAddress> {
    if (this.permissionBroker) {
      const addr = this.permissionBroker.address();
      if (addr) return addr;
    }
    const broker = new PermissionBrokerServer({
      host,
      port,
      authToken,
      resolvePermission: async (payload) => this.resolveBrokerPermission(payload),
    });
    this.permissionBroker = broker;
    const addr = await broker.start();
    this.logger(`ACP permission broker listening on ${addr.url}/permission`);
    return addr;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const session of this.sessions.values()) {
      session.activeTurnController?.abort();
      await closeMcpTools(session.mcpTools);
    }

    for (const [id, pending] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(id);
      pending.reject(new Error('ACP server closed'));
    }

    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }

    if (this.permissionBroker) {
      const broker = this.permissionBroker;
      this.permissionBroker = null;
      await broker.close().catch(() => {});
    }
  }

  private writeMessage(msg: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): void {
    if (this.closed || this.output.destroyed || !this.output.writable) return;
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  private sendResult(id: string | number, result: unknown): void {
    this.writeMessage({ jsonrpc: '2.0', id, result });
  }

  private sendError(id: string | number | null, code: number, message: string, data?: unknown): void {
    this.writeMessage({
      jsonrpc: '2.0',
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeMessage({ jsonrpc: '2.0', method, params });
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(new Error('Request aborted'));
    }
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pendingRequests.has(id)) return;
        this.pendingRequests.delete(id);
        reject(new Error('Request aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      this.pendingRequests.set(id, {
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });

      this.writeMessage({ jsonrpc: '2.0', id, method, params });
    });
  }

  private async requestClientPermissionPayload(
    sessionId: string,
    req: PermissionRequest,
    signal?: AbortSignal,
  ): Promise<PermissionResponsePayload> {
    try {
      const toolCall = {
        toolCallId: req.call.id,
        title: req.summary || summarizeToolTitle(req.call),
        kind: inferToolKind(req.call.tool),
        status: 'pending',
        rawInput: req.call.args,
        content: buildToolCallContent(req.call, undefined, req.commandPreview, req.unifiedDiff),
      };
      const rawResponse = await this.sendRequest(
        'session/request_permission',
        {
          sessionId,
          toolCall,
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow_session', name: 'Allow for session', kind: 'allow_always' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
        signal,
      );
      return parsePermissionDecision(rawResponse);
    } catch (err) {
      return {
        decision: 'deny',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async resolveBrokerPermission(
    payload: PermissionRequestPayload,
  ): Promise<PermissionResponsePayload> {
    const targetId =
      payload.sessionId && this.sessions.has(payload.sessionId)
        ? payload.sessionId
        : this.activeSessionId;
    if (!targetId || !this.sessions.has(targetId)) {
      return { decision: 'deny', reason: 'No active ACP session' };
    }
    const session = this.sessions.get(targetId)!;
    return this.requestClientPermissionPayload(
      targetId,
      {
        call: payload.call,
        summary: payload.summary,
        unifiedDiff: payload.unifiedDiff,
        commandPreview: payload.commandPreview,
      },
      session.activeTurnController?.signal,
    );
  }

  private async handleLine(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.sendError(
        null,
        -32700,
        `Parse error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.sendError(null, -32600, 'Invalid Request: expected JSON object');
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const hasMethod = typeof msg.method === 'string';
    const hasId = msg.id !== undefined && msg.id !== null;

    // Outbound request response from client (e.g. session/request_permission).
    if (!hasMethod && hasId) {
      const pending = this.pendingRequests.get(Number(msg.id));
      if (!pending) return;
      this.pendingRequests.delete(Number(msg.id));
      if (msg.error && typeof msg.error === 'object') {
        const errRec = msg.error as Record<string, unknown>;
        pending.reject(
          new Error(
            typeof errRec.message === 'string' ? errRec.message : 'JSON-RPC error',
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (!hasMethod) {
      this.sendError(hasId ? (msg.id as string | number) : null, -32600, 'Invalid Request');
      return;
    }

    const method = msg.method as string;
    const params =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    const id = hasId ? (msg.id as string | number) : null;

    try {
      const result = await this.dispatch(method, params, id !== null);
      if (id !== null) {
        this.sendResult(id, result);
      }
    } catch (err) {
      if (id !== null) {
        const rpcErr = err as { code?: number; message?: string };
        this.sendError(
          id,
          typeof rpcErr.code === 'number' ? rpcErr.code : -32000,
          rpcErr.message ?? String(err),
        );
      } else {
        this.logger(`Notification ${method} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async dispatch(
    method: string,
    params: Record<string, unknown>,
    _isRequest: boolean,
  ): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.handleInitialize(params);
      case 'notifications/initialized':
        return undefined;
      case 'session/new':
        return this.handleSessionNew(params);
      case 'session/resume':
      case 'session/load':
        return this.handleSessionResume(params);
      case 'session/set_model':
        return {};
      case 'session/set_mode':
        return {};
      case 'session/set_config_option':
        return {};
      case 'session/prompt':
        return this.handleSessionPrompt(params);
      case 'session/cancel':
        return this.handleSessionCancel(params);
      case 'session/close':
        return this.handleSessionClose(params);
      default: {
        const err = new Error(`Method not found: ${method}`) as Error & { code: number };
        err.code = -32601;
        throw err;
      }
    }
  }

  private async handleInitialize(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    // Advertise the highest ACP protocol version this server actually implements (v1).
    // Echoing an unsupported v2 causes ACP v2 clients (e.g. T3 Code) to wait for v2
    // `state_update` idle notifications instead of finalizing turns on `session/prompt` return.
    const SUPPORTED_ACP_PROTOCOL_VERSION = 1;
    const requestedVersion =
      typeof params.protocolVersion === 'number' && Number.isFinite(params.protocolVersion)
        ? Math.trunc(params.protocolVersion)
        : SUPPORTED_ACP_PROTOCOL_VERSION;
    const negotiatedVersion = Math.max(
      1,
      Math.min(requestedVersion, SUPPORTED_ACP_PROTOCOL_VERSION),
    );

    if (this.checkShimHealthOnInit) {
      try {
        await this.shimClient.health();
      } catch (err) {
        this.logger(
          `muse-shim health probe failed during initialize: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      protocolVersion: negotiatedVersion,
      agentInfo: {
        name: 'muse-hands-acp',
        version: '0.1.0',
        title: 'Meta Muse (with Hands)',
      },
      agentCapabilities: {
        loadSession: false,
        mcpCapabilities: {
          http: true,
          sse: true,
        },
        promptCapabilities: {
          image: true,
          audio: false,
          embeddedContext: true,
        },
        sessionCapabilities: {
          resume: {},
        },
      },
      authMethods: [],
    };
  }

  private async handleSessionNew(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cwd =
      typeof params.cwd === 'string' && params.cwd.trim()
        ? params.cwd.trim()
        : process.cwd();
    const sessionId =
      typeof params.sessionId === 'string' && params.sessionId.trim()
        ? params.sessionId.trim()
        : `s_${crypto.randomUUID().slice(0, 8)}`;
    const title = typeof params.title === 'string' ? params.title : undefined;

    let created: { sessionId: string; museAnchorTag: string } = {
      sessionId,
      museAnchorTag: makeAnchorTag(sessionId),
    };
    try {
      const remote = await this.shimClient.createSession({ sessionId, title });
      created = {
        sessionId: remote.sessionId || sessionId,
        museAnchorTag: remote.museAnchorTag || makeAnchorTag(sessionId),
      };
    } catch (err) {
      this.logger(
        `muse-shim session create deferred (shim offline or unreachable): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const museAnchorTag = created.museAnchorTag;

    const baseRuntime = this.runtimeFactory({
      workspaceRoot: cwd,
      policy: this.policy,
      redactSecrets: this.redactSecrets,
      onRequestPermission: async (req): Promise<PermissionDecision> => {
        const session = this.sessions.get(sessionId);
        const resp = await this.requestClientPermissionPayload(
          sessionId,
          req,
          session?.activeTurnController?.signal,
        );
        return resp.decision;
      },
    });

    const mcpConfigs = parseMcpServersParam(params.mcpServers, this.logger);
    const mcpTools = await connectMcpServers(mcpConfigs, { cwd, logger: this.logger });
    const runtime = wrapRuntimeWithMcpTools(baseRuntime, mcpTools);

    const museSessionId = created.sessionId || sessionId;
    const loop = new AgentLoop({
      shimClient: this.shimClient,
      runtime,
      museSessionId,
      museAnchorTag,
      config: {
        shimBaseUrl: this.shimBaseUrl,
        maxToolRounds: this.maxToolRounds,
        maxRepairRetries: this.maxRepairRetries,
        maxPromptCharsInline: this.maxPromptCharsInline,
      },
    });

    this.sessions.set(sessionId, {
      sessionId,
      museSessionId,
      cwd,
      museAnchorTag,
      runtime,
      mcpTools,
      loop,
      activeTurnController: null,
    });
    this.activeSessionId = sessionId;

    return {
      sessionId,
      ...this.buildSessionCapabilitiesPayload(),
    };
  }

  private buildSessionCapabilitiesPayload(): Record<string, unknown> {
    return {
      models: {
        currentModelId: 'meta-muse-spark',
        availableModels: [
          {
            modelId: 'meta-muse-spark',
            name: 'Meta Muse (Android + Hands)',
            description: 'Official Meta Muse Android app (com.facebook.aura) with local workstation Hands',
          },
        ],
      },
      modes: {
        currentModeId: this.policy,
        availableModes: [
          {
            id: 'strict',
            name: 'Strict',
            description: 'Ask approval for all file edits and shell commands',
          },
          {
            id: 'workspace-write',
            name: 'Workspace Write',
            description: 'Auto-allow workspace edits, ask approval for shell commands',
          },
          {
            id: 'full-auto',
            name: 'Full Auto',
            description: 'Auto-allow all local Hands tools',
          },
        ],
      },
    };
  }

  private async handleSessionResume(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) {
      const err = new Error('Missing sessionId for session/resume') as Error & { code: number };
      err.code = -32602;
      throw err;
    }

    const existing = this.sessions.get(sessionId);
    const cwd =
      typeof params.cwd === 'string' && params.cwd.trim()
        ? params.cwd.trim()
        : (existing?.cwd ?? process.cwd());

    // Ensure app-shim knows this sessionId even if app-shim was restarted while idle.
    let museSessionId = existing?.museSessionId ?? sessionId;
    let museAnchorTag = existing?.museAnchorTag ?? makeAnchorTag(sessionId);
    try {
      const remote = await this.shimClient.createSession({ sessionId });
      museSessionId = remote.sessionId || sessionId;
      museAnchorTag = remote.museAnchorTag || museAnchorTag;
    } catch (err) {
      this.logger(
        `muse-shim session resume create deferred: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (existing) {
      await closeMcpTools(existing.mcpTools);
    }

    const baseRuntime = this.runtimeFactory({
      workspaceRoot: cwd,
      policy: this.policy,
      redactSecrets: this.redactSecrets,
      onRequestPermission: async (req): Promise<PermissionDecision> => {
        const session = this.sessions.get(sessionId);
        const resp = await this.requestClientPermissionPayload(
          sessionId,
          req,
          session?.activeTurnController?.signal,
        );
        return resp.decision;
      },
    });

    const mcpConfigs = parseMcpServersParam(params.mcpServers, this.logger);
    const mcpTools = await connectMcpServers(mcpConfigs, { cwd, logger: this.logger });
    const runtime = wrapRuntimeWithMcpTools(baseRuntime, mcpTools);

    const loop = new AgentLoop({
      shimClient: this.shimClient,
      runtime,
      museSessionId,
      museAnchorTag,
      hasSentPreamble: true,
      config: {
        shimBaseUrl: this.shimBaseUrl,
        maxToolRounds: this.maxToolRounds,
        maxRepairRetries: this.maxRepairRetries,
        maxPromptCharsInline: this.maxPromptCharsInline,
      },
    });

    this.sessions.set(sessionId, {
      sessionId,
      museSessionId,
      cwd,
      museAnchorTag,
      runtime,
      mcpTools,
      loop,
      activeTurnController: null,
    });
    this.activeSessionId = sessionId;

    return this.buildSessionCapabilitiesPayload();
  }

  private async handleSessionPrompt(
    params: Record<string, unknown>,
  ): Promise<{ stopReason: StopReason }> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const session = this.sessions.get(sessionId);
    if (!session) {
      const err = new Error(`Unknown session: ${sessionId}`) as Error & { code: number };
      err.code = -32602;
      throw err;
    }

    if (session.activeTurnController) {
      const err = new Error(`Session ${sessionId} already has an active prompt`) as Error & {
        code: number;
      };
      err.code = -32000;
      throw err;
    }

    const { text: promptText, attachments, tempFiles } = extractPromptPayload(params.prompt);
    const controller = new AbortController();
    session.activeTurnController = controller;
    this.activeSessionId = sessionId;

    const activeCalls = new Map<string, HandsToolCall>();

    try {
      const result = await session.loop.run(
        promptText,
        controller.signal,
        {
        onAssistantDelta: (chunk) => {
          this.sendNotification('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: chunk },
            },
          });
        },
        onToolCallStarted: (call) => {
          activeCalls.set(call.id, call);
          this.sendNotification('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: call.id,
              title: summarizeToolTitle(call),
              kind: inferToolKind(call.tool),
              status: 'in_progress',
              rawInput: call.args,
            },
          });
        },
        onToolCallFinished: (toolResult) => {
          const call = activeCalls.get(toolResult.id) ?? {
            id: toolResult.id,
            tool: toolResult.tool,
            args: {},
          };
          this.sendNotification('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: toolResult.id,
              status: toolResult.status === 'ok' ? 'completed' : 'failed',
              content: buildToolCallContent(call, toolResult),
              rawOutput: {
                status: toolResult.status,
                output: toolResult.output,
                ...(toolResult.unifiedDiff ? { unifiedDiff: toolResult.unifiedDiff } : {}),
                ...(toolResult.truncated ? { truncated: true } : {}),
              },
            },
          });
        },
        onHumanRequired: (reason, message) => {
          this.sendNotification('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: {
                type: 'text',
                text: `[WAITING_FOR_HUMAN: ${reason}] ${message}`,
              },
            },
          });
        },
        onStatus: (message) => {
          this.sendNotification('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: {
                type: 'text',
                text: `[Muse] ${message}`,
              },
            },
          });
        },
        },
        attachments,
      );

      return { stopReason: result.stopReason };
    } finally {
      session.activeTurnController = null;
      for (const tempPath of tempFiles) {
        try {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        } catch {
          // ignore temp cleanup errors
        }
      }
    }
  }

  private async handleSessionCancel(
    params: Record<string, unknown>,
  ): Promise<{ cancelled: boolean }> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { cancelled: false };
    }
    const wasRunning = Boolean(session.activeTurnController);
    session.activeTurnController?.abort();
    if (wasRunning) {
      void this.shimClient.cancelTurn(session.museSessionId).catch(() => {});
    }
    return { cancelled: wasRunning };
  }

  private async handleSessionClose(
    params: Record<string, unknown>,
  ): Promise<Record<string, never>> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const session = this.sessions.get(sessionId);
    if (session) {
      if (session.activeTurnController) {
        session.activeTurnController.abort();
        void this.shimClient.cancelTurn(session.museSessionId).catch(() => {});
      }
      await closeMcpTools(session.mcpTools);
      this.sessions.delete(sessionId);
      if (this.activeSessionId === sessionId) {
        this.activeSessionId = null;
      }
    }
    return {};
  }
}
