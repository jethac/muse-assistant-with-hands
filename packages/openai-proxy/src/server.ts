import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CreateSessionResponse, TurnStreamEvent } from '@muse-hands/shared';
import {
  buildChatCompletionResponse,
  buildMusePrompt,
  buildStreamChunk,
  parseMuseReplyToOpenAi,
  type OpenAiChatCompletionRequest,
} from './translator.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 7421;
const DEFAULT_SHIM_URL = 'http://127.0.0.1:7420';
const DEFAULT_MODEL = 'meta-muse-spark';
const DEFAULT_TURN_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

export interface OpenAiProxyOptions {
  host?: string;
  port?: number;
  shimUrl?: string;
  shimToken?: string;
  authToken?: string;
  defaultModel?: string;
  turnTimeoutMs?: number;
  maxBodyBytes?: number;
  fetchImpl?: typeof fetch;
}

export interface StartedProxyInfo {
  host: string;
  port: number;
  url: string;
}

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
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
        reject(new Error(`Request body exceeds ${maxBytes} bytes`));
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

async function* parseSseEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<TurnStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const parseBlock = (block: string): TurnStreamEvent | null => {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return null;
    const raw = dataLines.join('\n').trim();
    if (!raw || raw === '[DONE]') return null;
    return JSON.parse(raw) as TurnStreamEvent;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      while (true) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) break;
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const event = parseBlock(block);
        if (event) yield event;
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      const event = parseBlock(buffer);
      if (event) yield event;
    }
  } finally {
    reader.releaseLock();
  }
}

function sendOpenAiError(
  res: http.ServerResponse,
  statusCode: number,
  message: string,
  type = 'invalid_request_error',
  code: string | null = null,
): void {
  const payload = JSON.stringify({
    error: {
      message,
      type,
      param: null,
      code,
    },
  });
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload, 'utf8'),
  });
  res.end(payload);
}

/**
 * Find the safe prefix length of `text` that cannot be the start of a `<hands_call`
 * tag or fenced ```` ```xml\n<hands_call ```` block. Used when streaming with tools enabled
 * so raw XML tool envelopes never leak into OpenAI `delta.content` chunks.
 */
function findSafeProseEnd(text: string): { safeEnd: number; sawToolMarker: boolean } {
  const lower = text.toLowerCase();
  const markers = ['<hands_call', '```xml', '```json'];
  let earliest = -1;
  for (const marker of markers) {
    const idx = lower.indexOf(marker);
    if (idx !== -1 && (earliest === -1 || idx < earliest)) {
      earliest = idx;
    }
  }
  if (earliest !== -1) {
    return { safeEnd: earliest, sawToolMarker: true };
  }

  // Hold back a potential partial marker prefix at the end of the buffer.
  let holdBack = 0;
  for (const marker of markers) {
    const maxLen = Math.min(marker.length - 1, lower.length);
    for (let len = maxLen; len > 0; len -= 1) {
      if (lower.endsWith(marker.slice(0, len))) {
        holdBack = Math.max(holdBack, len);
        break;
      }
    }
  }
  return { safeEnd: Math.max(0, text.length - holdBack), sawToolMarker: false };
}

/**
 * Optional OpenAI-compatible HTTP proxy forwarding `/v1/chat/completions`
 * to `@muse-hands/app-shim` (`POST /sessions`, `POST /sessions/:id/turn`).
 */
export class OpenAiProxyServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly shimUrl: string;
  private readonly shimToken: string | undefined;
  private readonly authToken: string | undefined;
  private readonly defaultModel: string;
  private readonly turnTimeoutMs: number;
  private readonly maxBodyBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly httpServer: http.Server;

  constructor(options: OpenAiProxyOptions = {}) {
    this.host = options.host ?? DEFAULT_HOST;
    this.requestedPort = options.port ?? DEFAULT_PORT;
    this.shimUrl = (options.shimUrl ?? DEFAULT_SHIM_URL).replace(/\/+$/, '');
    this.shimToken = options.shimToken?.trim() || undefined;
    this.authToken = options.authToken?.trim() || undefined;
    this.defaultModel = options.defaultModel ?? DEFAULT_MODEL;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
  }

  getAddress(): StartedProxyInfo | null {
    const addr = this.httpServer.address();
    if (!addr || typeof addr === 'string') return null;
    const { port } = addr as AddressInfo;
    return {
      host: this.host,
      port,
      url: `http://${this.host}:${port}`,
    };
  }

  async start(): Promise<StartedProxyInfo> {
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
      throw new Error('Failed to determine bound address for openai-proxy server');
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

  private checkAuth(req: http.IncomingMessage): boolean {
    if (!this.authToken) return true;
    const provided = extractBearerToken(req.headers.authorization);
    if (!provided) return false;
    return timingSafeTokenEqual(provided, this.authToken);
  }

  private shimHeaders(accept = 'application/json'): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept,
    };
    if (this.shimToken) {
      headers.authorization = `Bearer ${this.shimToken}`;
    }
    return headers;
  }

  private sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload, 'utf8'),
    });
    res.end(payload);
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, accept',
      });
      res.end();
      return;
    }

    if (pathname === '/health' && method === 'GET') {
      this.sendJson(res, 200, {
        ok: true,
        service: 'muse-openai-proxy',
        shimUrl: this.shimUrl,
        model: this.defaultModel,
        authRequired: Boolean(this.authToken),
      });
      return;
    }

    if (!this.checkAuth(req)) {
      sendOpenAiError(res, 401, 'Invalid or missing Bearer token', 'authentication_error', 'invalid_api_key');
      return;
    }

    if (pathname === '/v1/models' && method === 'GET') {
      this.sendJson(res, 200, {
        object: 'list',
        data: [
          {
            id: this.defaultModel,
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: 'meta-muse',
          },
        ],
      });
      return;
    }

    if (pathname === '/v1/chat/completions' && method === 'POST') {
      await this.handleChatCompletions(req, res);
      return;
    }

    sendOpenAiError(res, 404, `Not found: ${pathname}`, 'invalid_request_error', 'not_found');
  }

  private async createShimSession(
    sessionId: string,
    title: string,
    signal: AbortSignal,
  ): Promise<CreateSessionResponse> {
    const response = await this.fetchImpl(`${this.shimUrl}/sessions`, {
      method: 'POST',
      headers: this.shimHeaders('application/json'),
      body: JSON.stringify({ sessionId, title }),
      signal,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`muse-shim POST /sessions failed (${response.status}): ${detail}`);
    }

    return (await response.json()) as CreateSessionResponse;
  }

  private async cancelShimTurn(sessionId: string): Promise<void> {
    try {
      await this.fetchImpl(`${this.shimUrl}/sessions/${encodeURIComponent(sessionId)}/cancel`, {
        method: 'POST',
        headers: this.shimHeaders('application/json'),
      });
    } catch {
      // Best-effort cancellation on client disconnect.
    }
  }

  private async handleChatCompletions(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let raw: string;
    try {
      raw = await readBody(req, this.maxBodyBytes);
    } catch (err) {
      sendOpenAiError(res, 413, err instanceof Error ? err.message : 'Body too large');
      return;
    }

    let payload: OpenAiChatCompletionRequest;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendOpenAiError(res, 400, 'Request body must be a JSON object');
        return;
      }
      payload = parsed as OpenAiChatCompletionRequest;
    } catch {
      sendOpenAiError(res, 400, 'Invalid JSON in request body');
      return;
    }

    if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
      sendOpenAiError(res, 400, 'Field "messages" must be a non-empty array');
      return;
    }

    const model = payload.model?.trim() || this.defaultModel;
    const stream = payload.stream === true;
    const prompt = buildMusePrompt(payload);
    const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
    const created = Math.floor(Date.now() / 1000);
    const sessionId =
      typeof payload.session_id === 'string' && payload.session_id.trim()
        ? payload.session_id.trim()
        : `oai_${crypto.randomBytes(6).toString('hex')}`;
    const toolsActive =
      Array.isArray(payload.tools) &&
      payload.tools.length > 0 &&
      payload.tool_choice !== 'none';

    const abortController = new AbortController();
    let clientDisconnected = false;
    const onClose = (): void => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        abortController.abort();
        void this.cancelShimTurn(sessionId);
      }
    };
    res.once('close', onClose);

    try {
      await this.createShimSession(sessionId, 'OpenAI Proxy Request', abortController.signal);

      const turnResponse = await this.fetchImpl(
        `${this.shimUrl}/sessions/${encodeURIComponent(sessionId)}/turn`,
        {
          method: 'POST',
          headers: this.shimHeaders('text/event-stream'),
          body: JSON.stringify({
            text: prompt,
            timeoutMs: this.turnTimeoutMs,
          }),
          signal: abortController.signal,
        },
      );

      if (!turnResponse.ok || !turnResponse.body) {
        const detail = await turnResponse.text().catch(() => '');
        sendOpenAiError(
          res,
          502,
          `muse-shim POST /sessions/${sessionId}/turn failed (${turnResponse.status}): ${detail}`,
          'api_error',
          'upstream_error',
        );
        return;
      }

      if (!stream) {
        let fullMarkdown = '';
        let accumulated = '';
        let doneReceived = false;

        for await (const event of parseSseEvents(turnResponse.body)) {
          if (event.type === 'turn.delta') {
            accumulated += event.textDelta;
          } else if (event.type === 'turn.done') {
            fullMarkdown = event.fullMarkdown;
            doneReceived = true;
          } else if (event.type === 'turn.human_required') {
            sendOpenAiError(
              res,
              503,
              `Human action required (${event.reason}): ${event.message}`,
              'api_error',
              event.reason.toLowerCase(),
            );
            return;
          } else if (event.type === 'turn.error') {
            sendOpenAiError(
              res,
              502,
              `muse-shim turn error (${event.code}): ${event.message}`,
              'api_error',
              event.code,
            );
            return;
          }
        }

        const rawReply = doneReceived ? fullMarkdown : accumulated;
        const parsedReply = parseMuseReplyToOpenAi(rawReply);
        const responseBody = buildChatCompletionResponse({
          id: completionId,
          created,
          model,
          prompt,
          rawReply,
          parsed: parsedReply,
        });
        this.sendJson(res, 200, responseBody);
        return;
      }

      // Streaming OpenAI SSE response.
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });

      const writeChunk = (chunk: unknown): void => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
      };

      writeChunk(
        buildStreamChunk({
          id: completionId,
          created,
          model,
          delta: { role: 'assistant' },
          finishReason: null,
        }),
      );

      let accumulated = '';
      let emittedLen = 0;
      let stoppedProseForTools = false;
      let fullMarkdown = '';
      let doneReceived = false;

      for await (const event of parseSseEvents(turnResponse.body)) {
        if (event.type === 'turn.delta') {
          accumulated += event.textDelta;
          if (!toolsActive) {
            if (event.textDelta) {
              writeChunk(
                buildStreamChunk({
                  id: completionId,
                  created,
                  model,
                  delta: { content: event.textDelta },
                  finishReason: null,
                }),
              );
              emittedLen = accumulated.length;
            }
          } else if (!stoppedProseForTools) {
            const { safeEnd, sawToolMarker } = findSafeProseEnd(accumulated);
            if (safeEnd > emittedLen) {
              const slice = accumulated.slice(emittedLen, safeEnd);
              writeChunk(
                buildStreamChunk({
                  id: completionId,
                  created,
                  model,
                  delta: { content: slice },
                  finishReason: null,
                }),
              );
              emittedLen = safeEnd;
            }
            if (sawToolMarker) {
              stoppedProseForTools = true;
            }
          }
        } else if (event.type === 'turn.done') {
          fullMarkdown = event.fullMarkdown;
          doneReceived = true;
        } else if (event.type === 'turn.human_required') {
          writeChunk({
            error: {
              message: `Human action required (${event.reason}): ${event.message}`,
              type: 'api_error',
              code: event.reason.toLowerCase(),
            },
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        } else if (event.type === 'turn.error') {
          writeChunk({
            error: {
              message: `muse-shim turn error (${event.code}): ${event.message}`,
              type: 'api_error',
              code: event.code,
            },
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
      }

      const rawReply = doneReceived ? fullMarkdown : accumulated;
      const parsedReply = parseMuseReplyToOpenAi(rawReply);

      if (toolsActive) {
        // Flush any remaining prose not yet streamed (e.g. prose after a tool block or held-back tail).
        const targetContent = parsedReply.content ?? '';
        if (targetContent.length > emittedLen) {
          const remaining = targetContent.startsWith(accumulated.slice(0, emittedLen))
            ? targetContent.slice(emittedLen)
            : targetContent;
          if (remaining.length > 0) {
            writeChunk(
              buildStreamChunk({
                id: completionId,
                created,
                model,
                delta: { content: remaining },
                finishReason: null,
              }),
            );
          }
        }

        if (parsedReply.toolCalls.length > 0) {
          writeChunk(
            buildStreamChunk({
              id: completionId,
              created,
              model,
              delta: {
                tool_calls: parsedReply.toolCalls.map((tc, index) => ({
                  index,
                  id: tc.id,
                  type: 'function',
                  function: {
                    name: tc.function.name,
                    arguments: tc.function.arguments,
                  },
                })),
              },
              finishReason: null,
            }),
          );
        }
      } else if (parsedReply.content && parsedReply.content.length > emittedLen && emittedLen === 0) {
        // Shim returned turn.done without prior deltas.
        writeChunk(
          buildStreamChunk({
            id: completionId,
            created,
            model,
            delta: { content: parsedReply.content },
            finishReason: null,
          }),
        );
      }

      writeChunk(
        buildStreamChunk({
          id: completionId,
          created,
          model,
          delta: {},
          finishReason: parsedReply.finishReason,
        }),
      );
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
    } catch (err) {
      if (clientDisconnected) return;
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendOpenAiError(res, 502, message, 'api_error', 'upstream_error');
      } else if (!res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({ error: { message, type: 'api_error', code: 'upstream_error' } })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }
    } finally {
      res.off('close', onClose);
    }
  }
}

export function createOpenAiProxyServer(options: OpenAiProxyOptions = {}): OpenAiProxyServer {
  return new OpenAiProxyServer(options);
}
