import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type {
  HandsToolCall,
  JsonRpcRequest,
  JsonRpcResponse,
  PermissionDecision,
  PermissionPolicy,
} from '@muse-hands/shared';
import {
  createHandsRuntime,
  type HandsRuntime,
  type HandsRuntimeOptions,
  type PullBundleOptions,
} from '@muse-hands/hands-runtime';
import { HttpPermissionBrokerClient } from './permission-broker.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 7422;
const DEFAULT_MCP_PATH = '/mcp';
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

const VALID_POLICIES = new Set<PermissionPolicy>(['strict', 'workspace-write', 'full-auto']);

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const VM_BRIDGE_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'workspace_pull_bundle',
    description:
      "Package non-ignored files from the active local workspace (skipping .git, node_modules, dist, .env*, private keys, and redacting secrets) into a compact JSON manifest for Muse's cloud VM.",
    inputSchema: {
      type: 'object',
      properties: {
        maxTotalBytes: {
          type: 'number',
          description: 'Maximum total byte budget across all included files.',
        },
        maxFileBytes: {
          type: 'number',
          description: 'Maximum size in bytes for any single included file.',
        },
        includePatterns: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional glob patterns selecting files to include.',
        },
      },
      additionalProperties: true,
    },
  },
  {
    name: 'workspace_push_patch',
    description:
      'Validate a unified git diff against the local workspace jail, request T3 Code permission approval via the ACP broker, and apply the patch atomically.',
    inputSchema: {
      type: 'object',
      properties: {
        unified_diff: {
          type: 'string',
          description: 'Unified diff generated inside Muse VM to apply to the local worktree.',
        },
      },
      required: ['unified_diff'],
      additionalProperties: false,
    },
  },
];

export interface HandsMcpServerOptions {
  host?: string;
  port?: number;
  mcpPath?: string;
  workspaceRoot: string;
  policy?: PermissionPolicy;
  authToken?: string;
  permissionUrl?: string;
  permissionBroker?: HttpPermissionBrokerClient;
  permissionFallback?: PermissionDecision;
  redactSecrets?: boolean;
  sessionId?: string;
  runtime?: HandsRuntime;
  runtimeFactory?: (options: HandsRuntimeOptions) => HandsRuntime;
  serverName?: string;
  serverVersion?: string;
  maxBodyBytes?: number;
}

export interface StartedServerInfo {
  host: string;
  port: number;
  url: string;
  mcpUrl: string;
}

interface AdminWorkspacePayload {
  workspaceRoot?: string;
  cwd?: string;
  policy?: string;
  sessionId?: string;
}

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    // Burn a constant-length compare so mismatch timing doesn't leak length trivially.
    const dummy = Buffer.alloc(expectedBuf.length);
    crypto.timingSafeEqual(dummy, expectedBuf);
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  return match ? match[1] : null;
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function jsonRpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePullBundleOptions(args: Record<string, unknown>): PullBundleOptions {
  const opts: PullBundleOptions = {};
  const maxTotal = args.maxTotalBytes ?? args.max_total_bytes;
  if (typeof maxTotal === 'number' && Number.isFinite(maxTotal) && maxTotal > 0) {
    opts.maxTotalBytes = Math.floor(maxTotal);
  }
  const maxFile = args.maxFileBytes ?? args.max_file_bytes;
  if (typeof maxFile === 'number' && Number.isFinite(maxFile) && maxFile > 0) {
    opts.maxFileBytes = Math.floor(maxFile);
  }
  const includePatterns = args.includePatterns ?? args.include_patterns;
  if (Array.isArray(includePatterns)) {
    opts.includePatterns = includePatterns.filter((item): item is string => typeof item === 'string');
  }
  return opts;
}

/**
 * Streamable HTTP MCP server exposing local `HandsRuntime` tools plus
 * VM bundle/patch bridge tools (`workspace_pull_bundle`, `workspace_push_patch`)
 * for Meta Muse Custom Connectors.
 */
export class HandsMcpServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly mcpPath: string;
  private readonly authToken: string | undefined;
  private readonly redactSecrets: boolean;
  private readonly runtimeFactory: (options: HandsRuntimeOptions) => HandsRuntime;
  private readonly permissionBroker: HttpPermissionBrokerClient;
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly maxBodyBytes: number;
  private readonly httpServer: http.Server;

  private workspaceRoot: string;
  private policy: PermissionPolicy;
  private sessionId: string | undefined;
  private runtime: HandsRuntime;
  private callCounter = 0;

  constructor(options: HandsMcpServerOptions) {
    this.host = options.host ?? DEFAULT_HOST;
    this.requestedPort = options.port ?? DEFAULT_PORT;
    this.mcpPath = normalizePath(options.mcpPath ?? DEFAULT_MCP_PATH);
    this.authToken = options.authToken?.trim() || undefined;
    this.redactSecrets = options.redactSecrets ?? true;
    this.runtimeFactory = options.runtimeFactory ?? createHandsRuntime;
    this.permissionBroker =
      options.permissionBroker ??
      new HttpPermissionBrokerClient({
        brokerUrl: options.permissionUrl,
        fallbackDecision: options.permissionFallback ?? 'deny',
      });
    this.serverName = options.serverName ?? 'muse-hands-mcp';
    this.serverVersion = options.serverVersion ?? '0.1.0';
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.policy = options.policy ?? 'strict';
    this.sessionId = options.sessionId;
    this.runtime = options.runtime ?? this.buildRuntime();

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
  }

  private buildRuntime(): HandsRuntime {
    return this.runtimeFactory({
      workspaceRoot: this.workspaceRoot,
      policy: this.policy,
      redactSecrets: this.redactSecrets,
      onRequestPermission: this.permissionBroker.toPermissionCallback(() => this.sessionId),
    });
  }

  getRuntime(): HandsRuntime {
    return this.runtime;
  }

  getPermissionBroker(): HttpPermissionBrokerClient {
    return this.permissionBroker;
  }

  setWorkspace(update: {
    workspaceRoot: string;
    policy?: PermissionPolicy;
    sessionId?: string;
  }): { workspaceRoot: string; policy: PermissionPolicy; sessionId: string | undefined } {
    this.workspaceRoot = path.resolve(update.workspaceRoot);
    if (update.policy !== undefined) {
      this.policy = update.policy;
    }
    if (update.sessionId !== undefined) {
      this.sessionId = update.sessionId || undefined;
    }
    this.runtime = this.buildRuntime();
    return {
      workspaceRoot: this.workspaceRoot,
      policy: this.policy,
      sessionId: this.sessionId,
    };
  }

  getAddress(): StartedServerInfo | null {
    const addr = this.httpServer.address();
    if (!addr || typeof addr === 'string') return null;
    const { port } = addr as AddressInfo;
    const url = `http://${this.host}:${port}`;
    return {
      host: this.host,
      port,
      url,
      mcpUrl: `${url}${this.mcpPath}`,
    };
  }

  async start(): Promise<StartedServerInfo> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        this.httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        this.httpServer.off('error', onError);
        resolve();
      };
      this.httpServer.once('error', onError);
      this.httpServer.once('listening', onListening);
      this.httpServer.listen(this.requestedPort, this.host);
    });

    const info = this.getAddress();
    if (!info) {
      throw new Error('Failed to determine bound address for hands-mcp server');
    }
    return info;
  }

  async close(): Promise<void> {
    if (!this.httpServer.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.httpServer.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  listMcpTools(): McpToolDefinition[] {
    const runtimeTools: McpToolDefinition[] = this.runtime.listTools().map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));

    const existingNames = new Set(runtimeTools.map((t) => t.name));
    const bridgeTools = VM_BRIDGE_TOOLS.filter((t) => !existingNames.has(t.name));
    return [...runtimeTools, ...bridgeTools];
  }

  private checkAuth(req: http.IncomingMessage): boolean {
    if (!this.authToken) return true;
    const provided = extractBearerToken(req.headers.authorization);
    if (!provided) return false;
    return timingSafeTokenEqual(provided, this.authToken);
  }

  private sendJson(
    res: http.ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload, 'utf8'),
      ...extraHeaders,
    });
    res.end(payload);
  }

  private sendMcpResponse(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    payload: JsonRpcResponse | JsonRpcResponse[],
    extraHeaders?: Record<string, string>,
  ): void {
    const accept = (req.headers.accept ?? '').toLowerCase();
    const wantsSse = accept.includes('text/event-stream');

    if (wantsSse) {
      const data = JSON.stringify(payload);
      const sseBody = `event: message\ndata: ${data}\n\n`;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        ...extraHeaders,
      });
      res.end(sseBody);
      return;
    }

    this.sendJson(res, 200, payload, extraHeaders);
  }

  private sendUnauthorized(res: http.ServerResponse): void {
    this.sendJson(res, 401, jsonRpcError(null, -32001, 'Unauthorized: invalid or missing Bearer token'), {
      'www-authenticate': 'Bearer realm="muse-hands-mcp"',
    });
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = normalizePath(url.pathname);

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, accept, mcp-session-id',
        'access-control-max-age': '86400',
      });
      res.end();
      return;
    }

    if (pathname === '/health' && method === 'GET') {
      this.sendJson(res, 200, {
        ok: true,
        service: this.serverName,
        version: this.serverVersion,
        workspaceRoot: this.workspaceRoot,
        policy: this.policy,
        sessionId: this.sessionId ?? null,
        authRequired: Boolean(this.authToken),
        permissionBrokerConfigured: this.permissionBroker.isConfigured,
        mcpPath: this.mcpPath,
        toolCount: this.listMcpTools().length,
      });
      return;
    }

    if (pathname === '/admin/workspace' && method === 'POST') {
      if (!this.checkAuth(req)) {
        this.sendUnauthorized(res);
        return;
      }
      await this.handleAdminWorkspace(req, res);
      return;
    }

    if (pathname === this.mcpPath) {
      if (!this.checkAuth(req)) {
        this.sendUnauthorized(res);
        return;
      }

      if (method === 'POST') {
        await this.handleMcpPost(req, res);
        return;
      }

      if (method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'GET') {
        res.writeHead(405, {
          allow: 'POST, DELETE, OPTIONS',
          'content-type': 'application/json; charset=utf-8',
        });
        res.end(
          JSON.stringify(
            jsonRpcError(null, -32000, 'Method Not Allowed: use POST for Streamable HTTP MCP requests'),
          ),
        );
        return;
      }

      res.writeHead(405, { allow: 'POST, DELETE, OPTIONS' });
      res.end();
      return;
    }

    this.sendJson(res, 404, { error: 'Not found', path: pathname });
  }

  private async handleAdminWorkspace(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let raw: string;
    try {
      raw = await readBody(req, 256 * 1024);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        this.sendJson(res, 413, { ok: false, error: err.message });
        return;
      }
      this.sendJson(res, 400, { ok: false, error: 'Failed to read request body' });
      return;
    }

    let parsed: AdminWorkspacePayload;
    try {
      const value = JSON.parse(raw) as unknown;
      if (!isObjectRecord(value)) {
        this.sendJson(res, 400, { ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      parsed = value as AdminWorkspacePayload;
    } catch {
      this.sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }

    const nextWorkspace = (parsed.workspaceRoot ?? parsed.cwd)?.trim();
    if (!nextWorkspace) {
      this.sendJson(res, 400, { ok: false, error: 'Missing required field "workspaceRoot" (or "cwd")' });
      return;
    }

    let nextPolicy: PermissionPolicy | undefined;
    if (parsed.policy !== undefined) {
      if (!VALID_POLICIES.has(parsed.policy as PermissionPolicy)) {
        this.sendJson(res, 400, {
          ok: false,
          error: `Invalid policy "${parsed.policy}". Expected one of: strict, workspace-write, full-auto`,
        });
        return;
      }
      nextPolicy = parsed.policy as PermissionPolicy;
    }

    const state = this.setWorkspace({
      workspaceRoot: nextWorkspace,
      policy: nextPolicy,
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined,
    });

    this.sendJson(res, 200, {
      ok: true,
      workspaceRoot: state.workspaceRoot,
      policy: state.policy,
      sessionId: state.sessionId ?? null,
    });
  }

  private async handleMcpPost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let raw: string;
    try {
      raw = await readBody(req, this.maxBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        this.sendJson(res, 413, jsonRpcError(null, -32000, err.message));
        return;
      }
      this.sendJson(res, 400, jsonRpcError(null, -32700, 'Failed to read request body'));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error: invalid JSON'));
      return;
    }

    const abortController = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once('close', onClose);

    try {
      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          this.sendJson(res, 400, jsonRpcError(null, -32600, 'Invalid Request: empty batch'));
          return;
        }
        const responses: JsonRpcResponse[] = [];
        let sessionHeader: string | undefined;
        for (const item of parsed) {
          const outcome = await this.dispatchJsonRpc(item, req, abortController.signal);
          if (outcome.sessionId) {
            sessionHeader = outcome.sessionId;
          }
          if (outcome.response) {
            responses.push(outcome.response);
          }
        }
        if (responses.length === 0) {
          res.writeHead(202);
          res.end();
          return;
        }
        const headers = sessionHeader ? { 'mcp-session-id': sessionHeader } : undefined;
        this.sendMcpResponse(req, res, responses, headers);
        return;
      }

      const outcome = await this.dispatchJsonRpc(parsed, req, abortController.signal);
      if (!outcome.response) {
        res.writeHead(202);
        res.end();
        return;
      }
      const headers = outcome.sessionId ? { 'mcp-session-id': outcome.sessionId } : undefined;
      this.sendMcpResponse(req, res, outcome.response, headers);
    } finally {
      res.off('close', onClose);
    }
  }

  private async dispatchJsonRpc(
    message: unknown,
    req: http.IncomingMessage,
    signal: AbortSignal,
  ): Promise<{ response: JsonRpcResponse | null; sessionId?: string }> {
    if (!isObjectRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      const id =
        isObjectRecord(message) && (typeof message.id === 'string' || typeof message.id === 'number')
          ? message.id
          : null;
      return { response: jsonRpcError(id, -32600, 'Invalid Request') };
    }

    const rpc = message as unknown as JsonRpcRequest;
    const isNotification = !Object.prototype.hasOwnProperty.call(message, 'id') || rpc.id === undefined;
    const id = isNotification ? null : (rpc.id ?? null);
    const params = isObjectRecord(rpc.params) ? rpc.params : {};

    try {
      switch (rpc.method) {
        case 'initialize': {
          const requestedVersion =
            typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
          const negotiatedVersion =
            requestedVersion && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
              ? requestedVersion
              : DEFAULT_PROTOCOL_VERSION;
          const existingSessionHeader = req.headers['mcp-session-id'];
          const mcpSessionId =
            typeof existingSessionHeader === 'string' && existingSessionHeader.trim()
              ? existingSessionHeader.trim()
              : `mcp_${crypto.randomUUID()}`;

          if (isNotification) return { response: null, sessionId: mcpSessionId };
          return {
            sessionId: mcpSessionId,
            response: jsonRpcResult(id, {
              protocolVersion: negotiatedVersion,
              capabilities: {
                tools: { listChanged: false },
              },
              serverInfo: {
                name: this.serverName,
                version: this.serverVersion,
              },
            }),
          };
        }

        case 'notifications/initialized':
        case 'notifications/cancelled':
          return { response: null };

        case 'ping':
          if (isNotification) return { response: null };
          return { response: jsonRpcResult(id, {}) };

        case 'tools/list':
          if (isNotification) return { response: null };
          return {
            response: jsonRpcResult(id, {
              tools: this.listMcpTools(),
            }),
          };

        case 'tools/call': {
          if (isNotification) return { response: null };
          const result = await this.executeToolCall(params, signal);
          return { response: jsonRpcResult(id, result.mcpResult ?? undefined) };
        }

        default:
          if (isNotification) return { response: null };
          return {
            response: jsonRpcError(id, -32601, `Method not found: ${rpc.method}`),
          };
      }
    } catch (err) {
      if (err instanceof RpcDispatchError) {
        return { response: jsonRpcError(id, err.code, err.message, err.data) };
      }
      const messageText = err instanceof Error ? err.message : String(err);
      return { response: jsonRpcError(id, -32603, `Internal error: ${messageText}`) };
    }
  }

  private async executeToolCall(
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ mcpResult: Record<string, unknown> }> {
    const toolName = typeof params.name === 'string' ? params.name.trim() : '';
    if (!toolName) {
      throw new RpcDispatchError(-32602, 'Invalid params: missing tool "name"');
    }

    const args = isObjectRecord(params.arguments) ? params.arguments : {};

    if (toolName === 'workspace_pull_bundle') {
      const bundleOptions = normalizePullBundleOptions(args);
      const bundle = await this.runtime.pullWorkspaceBundle(bundleOptions);
      return {
        mcpResult: {
          content: [{ type: 'text', text: JSON.stringify(bundle) }],
          structuredContent: bundle,
          isError: false,
        },
      };
    }

    if (toolName === 'workspace_push_patch') {
      const unifiedDiff = args.unified_diff ?? args.unifiedDiff;
      if (typeof unifiedDiff !== 'string' || !unifiedDiff.trim()) {
        return {
          mcpResult: {
            content: [
              {
                type: 'text',
                text: 'Invalid arguments: "unified_diff" must be a non-empty string.',
              },
            ],
            isError: true,
          },
        };
      }
      const patchResult = await this.runtime.pushWorkspacePatch(unifiedDiff, signal);
      return {
        mcpResult: {
          content: [{ type: 'text', text: JSON.stringify(patchResult) }],
          structuredContent: patchResult,
          isError: !patchResult.applied,
        },
      };
    }

    const knownTools = this.runtime.listTools();
    if (!knownTools.some((t) => t.name === toolName)) {
      throw new RpcDispatchError(-32602, `Unknown tool: ${toolName}`);
    }

    const call: HandsToolCall = {
      id: `mcp_${++this.callCounter}`,
      tool: toolName,
      args,
    };

    const result = await this.runtime.execute(call, signal);
    const structuredContent: Record<string, unknown> = {
      id: result.id,
      tool: result.tool,
      status: result.status,
      ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
      ...(result.unifiedDiff !== undefined ? { unifiedDiff: result.unifiedDiff } : {}),
    };

    return {
      mcpResult: {
        content: [{ type: 'text', text: result.output }],
        structuredContent,
        isError: result.status !== 'ok',
      },
    };
  }
}

class RpcDispatchError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcDispatchError';
  }
}

function normalizePath(p: string): string {
  const withSlash = p.startsWith('/') ? p : `/${p}`;
  if (withSlash.length > 1 && withSlash.endsWith('/')) {
    return withSlash.slice(0, -1);
  }
  return withSlash;
}

export function createHandsMcpServer(options: HandsMcpServerOptions): HandsMcpServer {
  return new HandsMcpServer(options);
}
