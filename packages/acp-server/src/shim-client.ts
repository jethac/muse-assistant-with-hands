import type {
  CreateSessionRequest,
  CreateSessionResponse,
  ShimHealth,
  SubmitTurnRequest,
  TurnStreamEvent,
} from '@muse-hands/shared';

export interface ShimClientOptions {
  baseUrl: string;
  bearerToken?: string;
  fetchImpl?: typeof fetch;
  /** Delay before a single automatic retry on connection failure (0 disables retry; default 600ms). */
  connectRetryDelayMs?: number;
}

export interface ShimClientLike {
  readonly baseUrl: string;
  health(signal?: AbortSignal): Promise<ShimHealth>;
  createSession(
    req: CreateSessionRequest,
    signal?: AbortSignal,
  ): Promise<CreateSessionResponse>;
  submitTurn(
    sessionId: string,
    req: SubmitTurnRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<TurnStreamEvent, void, undefined>;
  cancelTurn(sessionId: string, signal?: AbortSignal): Promise<void>;
}

export class ShimClientError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(message: string, status: number, body = '') {
    super(message);
    this.name = 'ShimClientError';
    this.status = status;
    this.body = body;
  }
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function parseSseEventBlock(block: string): TurnStreamEvent | null {
  const lines = block.split(/\r?\n/);
  let eventName = '';
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return null;
  const rawData = dataLines.join('\n').trim();
  if (!rawData || rawData === '[DONE]') return null;

  const parsed = JSON.parse(rawData) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid SSE TurnStreamEvent payload: ${rawData}`);
  }
  if (typeof parsed.type !== 'string' && eventName) {
    parsed.type = eventName;
  }
  return parsed as unknown as TurnStreamEvent;
}

/**
 * HTTP/SSE client for the local `muse-shim` daemon (default http://127.0.0.1:7420).
 */
export class ShimClient implements ShimClientLike {
  readonly baseUrl: string;
  private readonly bearerToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly connectRetryDelayMs: number;

  constructor(options: ShimClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.bearerToken = options.bearerToken?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.connectRetryDelayMs = options.connectRetryDelayMs ?? 600;
  }

  private buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.bearerToken) {
      headers.Authorization = `Bearer ${this.bearerToken}`;
    }
    return headers;
  }

  private formatNetworkError(err: unknown, context: string): ShimClientError {
    const baseMsg = err instanceof Error ? err.message : String(err);
    const cause =
      err instanceof Error && typeof err.cause === 'object' && err.cause !== null
        ? (err.cause as { code?: unknown; message?: unknown })
        : undefined;
    const code = typeof cause?.code === 'string' && cause.code ? cause.code : undefined;
    const causeMsg =
      typeof cause?.message === 'string' && cause.message && cause.message !== baseMsg
        ? cause.message
        : undefined;
    const detail = [code, causeMsg ?? baseMsg].filter(Boolean).join(': ');
    const hint =
      code === 'ECONNREFUSED' || /fetch failed/i.test(baseMsg)
        ? ' — Muse Hands Studio / app-shim appears to be offline; start Muse Hands Studio and retry'
        : '';
    return new ShimClientError(
      `Cannot reach muse-shim at ${this.baseUrl} (${context}: ${detail})${hint}`,
      0,
      detail,
    );
  }

  private async request(url: string, init: RequestInit, context: string): Promise<Response> {
    const maxAttempts = this.connectRetryDelayMs > 0 ? 2 : 1;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.fetchImpl(url, init);
      } catch (err) {
        if (
          init.signal?.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          throw err;
        }
        lastErr = err;
        if (attempt < maxAttempts) {
          await new Promise<void>((resolve) => setTimeout(resolve, this.connectRetryDelayMs));
        }
      }
    }
    throw this.formatNetworkError(lastErr, context);
  }

  private async expectOk(res: Response, context: string): Promise<Response> {
    if (res.ok) return res;
    let body = '';
    try {
      body = await res.text();
    } catch {
      body = '';
    }
    throw new ShimClientError(
      `muse-shim ${context} failed with HTTP ${res.status}${body ? `: ${body}` : ''}`,
      res.status,
      body,
    );
  }

  async health(signal?: AbortSignal): Promise<ShimHealth> {
    const res = await this.request(
      `${this.baseUrl}/health`,
      {
        method: 'GET',
        headers: this.buildHeaders({ Accept: 'application/json' }),
        signal,
      },
      'GET /health',
    );
    await this.expectOk(res, 'GET /health');
    return (await res.json()) as ShimHealth;
  }

  async createSession(
    req: CreateSessionRequest,
    signal?: AbortSignal,
  ): Promise<CreateSessionResponse> {
    const res = await this.request(
      `${this.baseUrl}/sessions`,
      {
        method: 'POST',
        headers: this.buildHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json',
        }),
        body: JSON.stringify(req),
        signal,
      },
      'POST /sessions',
    );
    await this.expectOk(res, 'POST /sessions');
    return (await res.json()) as CreateSessionResponse;
  }

  async *submitTurn(
    sessionId: string,
    req: SubmitTurnRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<TurnStreamEvent, void, undefined> {
    const url = `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/turn`;
    const context = `POST /sessions/${sessionId}/turn`;
    const reqInit: RequestInit = {
      method: 'POST',
      headers: this.buildHeaders({
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      }),
      body: JSON.stringify(req),
      signal,
    };
    let res = await this.request(url, reqInit, context);
    // If app-shim restarted and lost its in-memory session table, transparently re-register
    // the session and retry the turn once instead of failing with HTTP 404.
    if (res.status === 404) {
      try {
        await res.text();
      } catch {
        // ignore body drain error
      }
      await this.createSession({ sessionId }, signal);
      res = await this.request(url, reqInit, context);
    }
    await this.expectOk(res, context);

    if (!res.body) {
      throw new ShimClientError('muse-shim turn response had empty body', res.status);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // Normalize CRLF boundaries before scanning for SSE blank-line delimiters.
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
          const event = parseSseEventBlock(block);
          if (event) {
            yield event;
          }
        }
      }

      buffer += decoder.decode();
      const trailing = buffer.trim();
      if (trailing) {
        const event = parseSseEventBlock(trailing);
        if (event) {
          yield event;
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
  }

  async cancelTurn(sessionId: string, signal?: AbortSignal): Promise<void> {
    const url = `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/cancel`;
    const context = `POST /sessions/${sessionId}/cancel`;
    const res = await this.request(
      url,
      {
        method: 'POST',
        headers: this.buildHeaders({ Accept: 'application/json' }),
        signal,
      },
      context,
    );
    await this.expectOk(res, context);
  }
}
