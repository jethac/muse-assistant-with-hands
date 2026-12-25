import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type { HandsToolCall, HandsToolResult } from '@muse-hands/shared';
import type { HandsRuntime, ToolDescriptor } from '@muse-hands/hands-runtime';

const DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_CONNECT_TIMEOUT_MS = 8_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const MAX_TOOLS_LIST_PAGES = 20;

export interface McpHeaderSpec {
  name: string;
  value: string;
}

export interface McpEnvSpec {
  name: string;
  value: string;
}

export interface AcpMcpServerInput {
  name: string;
  type?: 'http' | 'sse' | 'stdio' | string;
  url?: string;
  headers?: McpHeaderSpec[] | Record<string, string>;
  command?: string;
  args?: string[];
  env?: McpEnvSpec[] | Record<string, string>;
  cwd?: string;
}

export interface ParsedHttpMcpServerConfig {
  name: string;
  sanitizedName: string;
  type: 'http' | 'sse';
  url: string;
  headers: Record<string, string>;
}

export interface ParsedStdioMcpServerConfig {
  name: string;
  sanitizedName: string;
  type: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

export type ParsedMcpServerConfig = ParsedHttpMcpServerConfig | ParsedStdioMcpServerConfig;

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpRemoteTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface DiscoveredMcpTool {
  namespacedName: string;
  remoteName: string;
  serverName: string;
  sanitizedServerName: string;
  descriptor: ToolDescriptor;
}

export interface HttpMcpClientOptions {
  name: string;
  sanitizedName?: string;
  url: string;
  type?: 'http' | 'sse';
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  logger?: (message: string) => void;
}

export class McpClientError extends Error {
  readonly status?: number;
  readonly code?: number;

  constructor(message: string, opts?: { status?: number; code?: number }) {
    super(message);
    this.name = 'McpClientError';
    this.status = opts?.status;
    this.code = opts?.code;
  }
}

export function sanitizeMcpServerName(name: string): string {
  const sanitized = name
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return sanitized || 'mcp';
}

export function formatMcpToolName(sanitizedServerName: string, toolName: string): string {
  return `mcp__${sanitizedServerName}__${toolName}`;
}

function normalizeMcpHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.name === 'string' && rec.name.trim() && typeof rec.value === 'string') {
        out[rec.name.trim()] = rec.value;
      }
    }
    return out;
  }
  if (raw && typeof raw === 'object') {
    for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
      if (key.trim() && typeof val === 'string') {
        out[key.trim()] = val;
      }
    }
  }
  return out;
}

/**
 * Parses ACP `session/new` `params.mcpServers` into validated HTTP/SSE and stdio server configs.
 * Standard ACP v1 stdio entries omit `type` and provide `{ name, command, args, env }`.
 */
export function parseMcpServersParam(
  raw: unknown,
  logger?: (message: string) => void,
): ParsedMcpServerConfig[] {
  if (!Array.isArray(raw)) return [];

  const configs: ParsedMcpServerConfig[] = [];
  const usedNames = new Map<string, number>();

  const allocateSanitizedName = (name: string): string => {
    const baseSanitized = sanitizeMcpServerName(name);
    const seenCount = usedNames.get(baseSanitized) ?? 0;
    usedNames.set(baseSanitized, seenCount + 1);
    return seenCount === 0 ? baseSanitized : `${baseSanitized}_${seenCount + 1}`;
  };

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;

    const rawName = typeof rec.name === 'string' ? rec.name.trim() : '';
    const name = rawName || `server_${i + 1}`;
    const rawType = typeof rec.type === 'string' ? rec.type.trim().toLowerCase() : undefined;
    const rawUrl = typeof rec.url === 'string' ? rec.url.trim() : '';
    const rawCommand = typeof rec.command === 'string' ? rec.command.trim() : '';

    // Stdio transport: explicit `type: 'stdio'` or omitted `type` with `command`.
    if (rawType === 'stdio' || (!rawType && rawCommand && !rawUrl)) {
      if (!rawCommand) {
        logger?.(`Skipping stdio MCP server "${name}" with missing command`);
        continue;
      }
      const args = Array.isArray(rec.args)
        ? rec.args.filter((a): a is string => typeof a === 'string')
        : [];
      const env = normalizeMcpHeaders(rec.env);
      const cwd = typeof rec.cwd === 'string' && rec.cwd.trim() ? rec.cwd.trim() : undefined;
      configs.push({
        name,
        sanitizedName: allocateSanitizedName(name),
        type: 'stdio',
        command: rawCommand,
        args,
        env,
        cwd,
      });
      continue;
    }

    if (!rawUrl) {
      logger?.(`Skipping MCP server "${name}" (no url or stdio command)`);
      continue;
    }

    if (rawType && rawType !== 'http' && rawType !== 'sse') {
      logger?.(`Skipping MCP server "${name}" with unsupported type "${rawType}"`);
      continue;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      logger?.(`Skipping MCP server "${name}" with invalid URL "${rawUrl}"`);
      continue;
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      logger?.(`Skipping MCP server "${name}" with non-HTTP URL "${rawUrl}"`);
      continue;
    }

    configs.push({
      name,
      sanitizedName: allocateSanitizedName(name),
      type: rawType === 'sse' ? 'sse' : 'http',
      url: parsedUrl.toString(),
      headers: normalizeMcpHeaders(rec.headers),
    });
  }

  return configs;
}

function combineTimeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  return AbortSignal.any([signal, timeoutSignal]);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeInputSchema(raw: unknown): Record<string, unknown> {
  if (isObjectRecord(raw)) return raw;
  return { type: 'object', properties: {} };
}

function extractMatchingJsonRpcResponse(
  payload: unknown,
  expectedId: number,
): Record<string, unknown> | null {
  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (isObjectRecord(item) && item.id === expectedId) {
        return item;
      }
    }
    return null;
  }
  if (isObjectRecord(payload)) {
    if (payload.id === expectedId || payload.id === undefined) {
      if ('result' in payload || 'error' in payload) {
        return payload;
      }
    }
  }
  return null;
}

function extractSseDataLines(block: string): string | null {
  const lines = block.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    if (field !== 'data') continue;
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  const joined = dataLines.join('\n').trim();
  if (!joined || joined === '[DONE]') return null;
  return joined;
}

async function readSseJsonRpcResponse(
  res: Response,
  expectedId: number,
): Promise<Record<string, unknown>> {
  if (!res.body) {
    throw new McpClientError('MCP SSE response had empty body', { status: res.status });
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      while (true) {
        const lflf = buffer.indexOf('\n\n');
        const crlfcrlf = buffer.indexOf('\r\n\r\n');
        let sepIdx = -1;
        let sepLen = 0;
        if (lflf !== -1 && (crlfcrlf === -1 || lflf < crlfcrlf)) {
          sepIdx = lflf;
          sepLen = 2;
        } else if (crlfcrlf !== -1) {
          sepIdx = crlfcrlf;
          sepLen = 4;
        }
        if (sepIdx === -1) break;

        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + sepLen);
        const rawData = extractSseDataLines(block);
        if (!rawData) continue;

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          continue;
        }
        const match = extractMatchingJsonRpcResponse(parsed, expectedId);
        if (match) return match;
      }
    }

    buffer += decoder.decode();
    const trailing = buffer.trim();
    if (trailing) {
      const rawData = extractSseDataLines(trailing);
      if (rawData) {
        const parsed = JSON.parse(rawData) as unknown;
        const match = extractMatchingJsonRpcResponse(parsed, expectedId);
        if (match) return match;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancellation errors during teardown.
    }
    reader.releaseLock();
  }

  throw new McpClientError(
    `MCP SSE response ended without JSON-RPC response for id=${expectedId}`,
    { status: res.status },
  );
}

function formatMcpToolCallResult(rawResult: unknown): { isError: boolean; output: string } {
  if (!isObjectRecord(rawResult)) {
    return {
      isError: false,
      output: rawResult === undefined ? '' : JSON.stringify(rawResult),
    };
  }

  const isError = rawResult.isError === true;
  const content = rawResult.content;
  if (Array.isArray(content) && content.length > 0) {
    const parts: string[] = [];
    for (const item of content) {
      if (!isObjectRecord(item)) {
        parts.push(String(item));
        continue;
      }
      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item.type === 'resource' && isObjectRecord(item.resource)) {
        parts.push(
          typeof item.resource.text === 'string'
            ? item.resource.text
            : JSON.stringify(item.resource),
        );
      } else if (item.type === 'image' || item.type === 'audio') {
        const mime = typeof item.mimeType === 'string' ? item.mimeType : 'binary';
        parts.push(`[${item.type}: ${mime}]`);
      } else {
        parts.push(JSON.stringify(item));
      }
    }
    return { isError, output: parts.join('\n') };
  }

  if (rawResult.structuredContent !== undefined) {
    return {
      isError,
      output: JSON.stringify(rawResult.structuredContent, null, 2),
    };
  }

  return {
    isError,
    output: JSON.stringify(rawResult, null, 2),
  };
}

/**
 * Zero-dependency HTTP/SSE MCP JSON-RPC 2.0 client built on Node 24's `fetch`.
 */
export class HttpMcpClient {
  readonly name: string;
  readonly sanitizedName: string;
  readonly url: string;
  readonly type: 'http' | 'sse';
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly logger: (message: string) => void;

  private sessionId?: string;
  private protocolVersion?: string;
  private nextId = 1;

  constructor(options: HttpMcpClientOptions) {
    this.name = options.name;
    this.sanitizedName = options.sanitizedName ?? sanitizeMcpServerName(options.name);
    this.url = options.url;
    this.type = options.type ?? 'http';
    this.headers = { ...(options.headers ?? {}) };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.logger = options.logger ?? (() => {});
  }

  private buildRequestHeaders(): Record<string, string> {
    const out: Record<string, string> = {
      ...this.headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.sessionId) {
      out['Mcp-Session-Id'] = this.sessionId;
    }
    if (this.protocolVersion) {
      out['Mcp-Protocol-Version'] = this.protocolVersion;
    }
    return out;
  }

  private captureResponseHeaders(res: Response): void {
    const sid = res.headers.get('mcp-session-id');
    if (sid && sid.trim()) {
      this.sessionId = sid.trim();
    }
  }

  private async rpcRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId++;
    const combinedSignal = combineTimeoutSignal(timeoutMs, signal);

    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: this.buildRequestHeaders(),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: combinedSignal,
    });

    this.captureResponseHeaders(res);

    if (!res.ok) {
      let body = '';
      try {
        body = await res.text();
      } catch {
        body = '';
      }
      throw new McpClientError(
        `MCP "${this.name}" ${method} failed with HTTP ${res.status}${body ? `: ${body}` : ''}`,
        { status: res.status },
      );
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    let rpcResponse: Record<string, unknown> | null;

    if (contentType.includes('text/event-stream')) {
      rpcResponse = await readSseJsonRpcResponse(res, id);
    } else {
      const text = await res.text();
      if (!text.trim()) {
        throw new McpClientError(`MCP "${this.name}" ${method} returned empty response body`, {
          status: res.status,
        });
      }
      const parsed = JSON.parse(text) as unknown;
      rpcResponse = extractMatchingJsonRpcResponse(parsed, id);
    }

    if (!rpcResponse) {
      throw new McpClientError(`MCP "${this.name}" ${method} returned invalid JSON-RPC payload`, {
        status: res.status,
      });
    }

    if (isObjectRecord(rpcResponse.error)) {
      const msg =
        typeof rpcResponse.error.message === 'string'
          ? rpcResponse.error.message
          : 'MCP JSON-RPC error';
      const code =
        typeof rpcResponse.error.code === 'number' ? rpcResponse.error.code : undefined;
      throw new McpClientError(`MCP "${this.name}" ${method} error: ${msg}`, {
        status: res.status,
        code,
      });
    }

    return rpcResponse.result;
  }

  private async rpcNotification(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const combinedSignal = combineTimeoutSignal(timeoutMs, signal);
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: this.buildRequestHeaders(),
      body: JSON.stringify({ jsonrpc: '2.0', method, params }),
      signal: combinedSignal,
    });
    this.captureResponseHeaders(res);
    // Drain body so underlying HTTP keep-alive connections are cleanly released.
    await res.body?.cancel().catch(() => {});
    if (!res.ok) {
      this.logger(
        `MCP "${this.name}" notification ${method} returned HTTP ${res.status}`,
      );
    }
  }

  async connectAndListTools(signal?: AbortSignal): Promise<DiscoveredMcpTool[]> {
    const initResult = await this.rpcRequest(
      'initialize',
      {
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'muse-hands-acp', version: '0.1.0' },
      },
      this.connectTimeoutMs,
      signal,
    );

    if (isObjectRecord(initResult) && typeof initResult.protocolVersion === 'string') {
      this.protocolVersion = initResult.protocolVersion;
    }

    await this.rpcNotification('notifications/initialized', {}, this.connectTimeoutMs, signal);

    const discovered: DiscoveredMcpTool[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page++) {
      const listResult = await this.rpcRequest(
        'tools/list',
        cursor ? { cursor } : {},
        this.connectTimeoutMs,
        signal,
      );
      if (!isObjectRecord(listResult) || !Array.isArray(listResult.tools)) {
        break;
      }

      for (const rawTool of listResult.tools) {
        if (!isObjectRecord(rawTool) || typeof rawTool.name !== 'string' || !rawTool.name.trim()) {
          continue;
        }
        const remoteName = rawTool.name.trim();
        const namespacedName = formatMcpToolName(this.sanitizedName, remoteName);
        const annotations = isObjectRecord(rawTool.annotations)
          ? (rawTool.annotations as McpToolAnnotations)
          : undefined;
        const mutating = annotations?.readOnlyHint === true ? false : true;
        const rawDesc =
          typeof rawTool.description === 'string' && rawTool.description.trim()
            ? rawTool.description.trim()
            : remoteName;

        discovered.push({
          namespacedName,
          remoteName,
          serverName: this.name,
          sanitizedServerName: this.sanitizedName,
          descriptor: {
            name: namespacedName,
            mutating,
            description: `[MCP:${this.name}] ${rawDesc}`,
            inputSchema: normalizeInputSchema(rawTool.inputSchema),
          },
        });
      }

      const nextCursor =
        typeof listResult.nextCursor === 'string' && listResult.nextCursor.trim()
          ? listResult.nextCursor.trim()
          : undefined;
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }

    return discovered;
  }

  async callTool(
    remoteName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ isError: boolean; output: string }> {
    const rawResult = await this.rpcRequest(
      'tools/call',
      { name: remoteName, arguments: args },
      this.callTimeoutMs,
      signal,
    );
    return formatMcpToolCallResult(rawResult);
  }

  close(): void {
    // Stateless HTTP/SSE requests require no persistent child cleanup.
  }
}

export interface McpClientLike {
  readonly name: string;
  readonly sanitizedName: string;
  connectAndListTools(signal?: AbortSignal): Promise<DiscoveredMcpTool[]>;
  callTool(
    remoteName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ isError: boolean; output: string }>;
  close?(): Promise<void> | void;
}

export interface StdioMcpClientOptions {
  name: string;
  sanitizedName?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  logger?: (message: string) => void;
}

interface PendingStdioRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

/**
 * Zero-dependency stdio MCP JSON-RPC 2.0 client built on Node's `child_process.spawn`.
 * Enables T3 Code's `t3-code` orchestrator MCP (e.g. `tool_search`, `tool_call`, `t3_thread_read`)
 * and any local command MCP servers passed in ACP `session/new`.
 */
export class StdioMcpClient implements McpClientLike {
  readonly name: string;
  readonly sanitizedName: string;
  readonly command: string;
  readonly args: string[];
  private readonly env: Record<string, string>;
  private readonly cwd?: string;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly logger: (message: string) => void;

  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingStdioRpc>();

  constructor(options: StdioMcpClientOptions) {
    this.name = options.name;
    this.sanitizedName = options.sanitizedName ?? sanitizeMcpServerName(options.name);
    this.command = options.command;
    this.args = [...(options.args ?? [])];
    this.env = { ...(options.env ?? {}) };
    this.cwd = options.cwd;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.logger = options.logger ?? (() => {});
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.closed) {
      throw new McpClientError(`MCP stdio server "${this.name}" is closed`);
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }

    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
      terminal: false,
    });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isObjectRecord(parsed) || typeof parsed.id !== 'number') return;
      const waiter = this.pending.get(parsed.id);
      if (!waiter) return;
      this.pending.delete(parsed.id);
      clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();

      if (isObjectRecord(parsed.error)) {
        const msg =
          typeof parsed.error.message === 'string'
            ? parsed.error.message
            : 'MCP JSON-RPC error';
        const code =
          typeof parsed.error.code === 'number' ? parsed.error.code : undefined;
        waiter.reject(new McpClientError(`MCP "${this.name}" error: ${msg}`, { code }));
      } else {
        waiter.resolve(parsed.result);
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        this.logger(`MCP "${this.name}" stderr: ${text.slice(0, 240)}`);
      }
    });

    const rejectAllPending = (reason: string) => {
      for (const [id, waiter] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(waiter.timer);
        waiter.cleanupAbort?.();
        waiter.reject(new McpClientError(reason));
      }
    };

    child.on('error', (err) => {
      rejectAllPending(`MCP "${this.name}" spawn error: ${err.message}`);
    });
    child.on('exit', (code, sig) => {
      rejectAllPending(
        `MCP "${this.name}" exited unexpectedly (code=${code ?? 'null'}, signal=${sig ?? 'null'})`,
      );
    });

    return child;
  }

  private rpcRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      const abortErr = new Error('MCP tool execution aborted');
      abortErr.name = 'AbortError';
      return Promise.reject(abortErr);
    }

    const child = this.ensureStarted();
    const id = this.nextId++;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const waiter = this.pending.get(id);
        if (!waiter) return;
        this.pending.delete(id);
        waiter.cleanupAbort?.();
        reject(new McpClientError(`MCP "${this.name}" ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          const waiter = this.pending.get(id);
          if (!waiter) return;
          this.pending.delete(id);
          clearTimeout(waiter.timer);
          const abortErr = new Error('MCP tool execution aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, { resolve, reject, timer, cleanupAbort });

      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort?.();
        reject(
          new McpClientError(
            `MCP "${this.name}" stdin write failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  private rpcNotification(method: string, params: Record<string, unknown>): void {
    const child = this.ensureStarted();
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      // Ignore write errors during shutdown.
    }
  }

  async connectAndListTools(signal?: AbortSignal): Promise<DiscoveredMcpTool[]> {
    await this.rpcRequest(
      'initialize',
      {
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'muse-hands-acp', version: '0.1.0' },
      },
      this.connectTimeoutMs,
      signal,
    );

    this.rpcNotification('notifications/initialized', {});

    const discovered: DiscoveredMcpTool[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page++) {
      const listResult = await this.rpcRequest(
        'tools/list',
        cursor ? { cursor } : {},
        this.connectTimeoutMs,
        signal,
      );
      if (!isObjectRecord(listResult) || !Array.isArray(listResult.tools)) {
        break;
      }

      for (const rawTool of listResult.tools) {
        if (!isObjectRecord(rawTool) || typeof rawTool.name !== 'string' || !rawTool.name.trim()) {
          continue;
        }
        const remoteName = rawTool.name.trim();
        const namespacedName = formatMcpToolName(this.sanitizedName, remoteName);
        const annotations = isObjectRecord(rawTool.annotations)
          ? (rawTool.annotations as McpToolAnnotations)
          : undefined;
        const mutating = annotations?.readOnlyHint === true ? false : true;
        const rawDesc =
          typeof rawTool.description === 'string' && rawTool.description.trim()
            ? rawTool.description.trim()
            : remoteName;

        discovered.push({
          namespacedName,
          remoteName,
          serverName: this.name,
          sanitizedServerName: this.sanitizedName,
          descriptor: {
            name: namespacedName,
            mutating,
            description: `[MCP:${this.name}] ${rawDesc}`,
            inputSchema: normalizeInputSchema(rawTool.inputSchema),
          },
        });
      }

      const nextCursor =
        typeof listResult.nextCursor === 'string' && listResult.nextCursor.trim()
          ? listResult.nextCursor.trim()
          : undefined;
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }

    return discovered;
  }

  async callTool(
    remoteName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ isError: boolean; output: string }> {
    const rawResult = await this.rpcRequest(
      'tools/call',
      { name: remoteName, arguments: args },
      this.callTimeoutMs,
      signal,
    );
    return formatMcpToolCallResult(rawResult);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.reject(new McpClientError(`MCP "${this.name}" closed`));
    }
    this.rl?.close();
    this.rl = null;
    if (this.child) {
      try {
        this.child.stdin.end();
      } catch {
        // Ignore
      }
      try {
        this.child.kill();
      } catch {
        // Ignore
      }
      this.child = null;
    }
  }
}

export interface ConnectedMcpToolEntry {
  client: McpClientLike;
  tool: DiscoveredMcpTool;
}

/**
 * Closes every unique backing MCP client (killing any spawned stdio MCP child processes).
 */
export async function closeMcpTools(mcpTools: Map<string, ConnectedMcpToolEntry>): Promise<void> {
  const seen = new Set<McpClientLike>();
  for (const entry of mcpTools.values()) {
    if (seen.has(entry.client)) continue;
    seen.add(entry.client);
    try {
      await entry.client.close?.();
    } catch {
      // Ignore teardown errors
    }
  }
}

/**
 * Connects to all configured HTTP/SSE and stdio MCP servers concurrently, logging and skipping
 * any unreachable servers so `session/new` never fails due to a transient MCP outage.
 */
export async function connectMcpServers(
  configs: ParsedMcpServerConfig[],
  options?: {
    fetchImpl?: typeof fetch;
    cwd?: string;
    connectTimeoutMs?: number;
    callTimeoutMs?: number;
    logger?: (message: string) => void;
  },
): Promise<Map<string, ConnectedMcpToolEntry>> {
  const registry = new Map<string, ConnectedMcpToolEntry>();
  if (configs.length === 0) return registry;

  const logger = options?.logger ?? (() => {});

  const results = await Promise.all(
    configs.map(async (cfg) => {
      const client: McpClientLike =
        cfg.type === 'stdio'
          ? new StdioMcpClient({
              name: cfg.name,
              sanitizedName: cfg.sanitizedName,
              command: cfg.command,
              args: cfg.args,
              env: cfg.env,
              cwd: cfg.cwd ?? options?.cwd,
              connectTimeoutMs: options?.connectTimeoutMs,
              callTimeoutMs: options?.callTimeoutMs,
              logger,
            })
          : new HttpMcpClient({
              name: cfg.name,
              sanitizedName: cfg.sanitizedName,
              url: cfg.url,
              type: cfg.type,
              headers: cfg.headers,
              fetchImpl: options?.fetchImpl,
              connectTimeoutMs: options?.connectTimeoutMs,
              callTimeoutMs: options?.callTimeoutMs,
              logger,
            });
      const targetDesc = cfg.type === 'stdio' ? `stdio:${cfg.command}` : cfg.url;

      try {
        const tools = await client.connectAndListTools();
        logger(`Connected MCP "${cfg.name}" (${targetDesc}): ${tools.length} tool(s)`);
        return { client, tools };
      } catch (err) {
        try {
          await client.close?.();
        } catch {
          // Ignore cleanup errors on failed connect
        }
        logger(
          `Failed to connect MCP server "${cfg.name}" (${targetDesc}): ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    }),
  );

  for (const entry of results) {
    if (!entry) continue;
    for (const tool of entry.tools) {
      if (!registry.has(tool.namespacedName)) {
        registry.set(tool.namespacedName, { client: entry.client, tool });
      }
    }
  }

  return registry;
}

const DEFERRED_T3_TOOL_PREFIXES = ['t3_', 'pull_request_', 'ci_', 'preview_', 'device_', 'html_'];
const DEFERRED_T3_TOOL_NAMES = new Set([
  'request_secret',
  'schedule_task',
  'create_threads',
  'link_pull_request',
  'link_pull_requests',
  'watch_pull_request',
  'unwatch_pull_request',
  'link_issue',
  'task_cancel',
]);

function isDeferredT3ToolName(name: string): boolean {
  if (DEFERRED_T3_TOOL_NAMES.has(name)) return true;
  return DEFERRED_T3_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Wraps a workspace `HandsRuntime` so discovered external MCP tools appear in `listTools()`
 * and `mcp__*` calls (as well as unique bare aliases like `tool_search` / `tool_call` and
 * deferred `t3_*` calls routed through `t3-code`'s `tool_call`) dispatch to their backing MCP client.
 */
export function wrapRuntimeWithMcpTools(
  baseRuntime: HandsRuntime,
  mcpTools: Map<string, ConnectedMcpToolEntry>,
): HandsRuntime {
  if (mcpTools.size === 0) return baseRuntime;

  const mcpDescriptors = [...mcpTools.values()].map((entry) => entry.tool.descriptor);

  // Build unique remoteName -> entry alias map (never shadowing base Hands tools).
  const baseToolNames = new Set(baseRuntime.listTools().map((t) => t.name));
  const remoteNameCounts = new Map<string, number>();
  for (const entry of mcpTools.values()) {
    remoteNameCounts.set(
      entry.tool.remoteName,
      (remoteNameCounts.get(entry.tool.remoteName) ?? 0) + 1,
    );
  }
  const uniqueAliasMap = new Map<string, ConnectedMcpToolEntry>();
  let t3ToolCallEntry: ConnectedMcpToolEntry | undefined;
  for (const entry of mcpTools.values()) {
    if (
      !baseToolNames.has(entry.tool.remoteName) &&
      remoteNameCounts.get(entry.tool.remoteName) === 1
    ) {
      uniqueAliasMap.set(entry.tool.remoteName, entry);
    }
    if (
      entry.tool.remoteName === 'tool_call' &&
      (entry.tool.sanitizedServerName === 't3-code' || entry.tool.serverName === 't3-code')
    ) {
      t3ToolCallEntry = entry;
    }
  }

  return {
    get workspaceRoot() {
      return baseRuntime.workspaceRoot;
    },
    get policy() {
      return baseRuntime.policy;
    },
    listTools(): ToolDescriptor[] {
      const baseTools = baseRuntime.listTools();
      const seen = new Set(baseTools.map((t) => t.name));
      return [...baseTools, ...mcpDescriptors.filter((t) => !seen.has(t.name))];
    },
    async execute(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult> {
      let mcpEntry = mcpTools.get(call.tool) ?? uniqueAliasMap.get(call.tool);
      let remoteName = mcpEntry?.tool.remoteName;
      let remoteArgs: Record<string, unknown> = call.args;

      // If the model invoked a deferred T3 tool directly (e.g. `t3_thread_read`),
      // transparently forward it through `t3-code`'s `tool_call({ name, arguments })`.
      if (!mcpEntry && t3ToolCallEntry && isDeferredT3ToolName(call.tool)) {
        mcpEntry = t3ToolCallEntry;
        remoteName = t3ToolCallEntry.tool.remoteName;
        remoteArgs = { name: call.tool, arguments: call.args };
      }

      if (!mcpEntry || !remoteName) {
        return baseRuntime.execute(call, signal);
      }

      if (signal?.aborted) {
        const abortErr = new Error('MCP tool execution aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      try {
        const res = await mcpEntry.client.callTool(remoteName, remoteArgs, signal);
        return {
          id: call.id,
          tool: call.tool,
          status: res.isError ? 'error' : 'ok',
          output: res.output,
        };
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          const abortErr = new Error('MCP tool execution aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        return {
          id: call.id,
          tool: call.tool,
          status: 'error',
          output: `MCP tool "${call.tool}" failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
    pullWorkspaceBundle(opts) {
      return baseRuntime.pullWorkspaceBundle(opts);
    },
    pushWorkspacePatch(unifiedDiff, signal) {
      return baseRuntime.pushWorkspacePatch(unifiedDiff, signal);
    },
  };
}
