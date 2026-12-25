import { timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type {
  CreateSessionRequest,
  SubmitTurnRequest,
  TurnStreamEvent,
} from '@muse-hands/shared';
import { SessionNotFoundError, type ShimEngine } from './engine.js';

export const DEFAULT_SHIM_HOST = '127.0.0.1';
export const DEFAULT_SHIM_PORT = 7420;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

export interface ShimServerOptions {
  engine: ShimEngine;
  host?: string;
  port?: number;
  authToken?: string;
}

export interface ShimServerHandle {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  start(): Promise<string>;
  stop(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
  });
  res.end(payload);
}

function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body exceeds 16 MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
      } catch (err) {
        reject(
          new Error(
            `Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });

    req.on('error', reject);
  });
}

function isAuthorized(req: IncomingMessage, authToken?: string): boolean {
  if (!authToken) return true;
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1]!, 'utf8');
  const expected = Buffer.from(authToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function writeSseEvent(res: ServerResponse, event: TurnStreamEvent): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export function createShimServer(options: ShimServerOptions): ShimServerHandle {
  const host = options.host ?? DEFAULT_SHIM_HOST;
  const initialPort = options.port ?? DEFAULT_SHIM_PORT;
  const engine = options.engine;
  const authToken = options.authToken?.trim() || undefined;

  let boundPort = initialPort;

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${host}:${boundPort}`);
    const pathname = url.pathname;

    if (!isAuthorized(req, authToken)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    try {
      // GET /health
      if (method === 'GET' && pathname === '/health') {
        const health = await engine.getHealth();
        sendJson(res, 200, health);
        return;
      }

      // POST /sessions
      if (method === 'POST' && pathname === '/sessions') {
        const body = await readJsonBody<CreateSessionRequest>(req);
        if (!body.sessionId || typeof body.sessionId !== 'string') {
          sendJson(res, 400, { error: 'sessionId string is required' });
          return;
        }
        const created = await engine.createSession(body);
        sendJson(res, 201, created);
        return;
      }

      // POST /sessions/:id/turn (SSE)
      const turnMatch = /^\/sessions\/([^/]+)\/turn$/.exec(pathname);
      if (method === 'POST' && turnMatch) {
        const sessionId = decodeURIComponent(turnMatch[1]!);
        if (!engine.getSession(sessionId)) {
          sendJson(res, 404, { error: `Unknown session: ${sessionId}` });
          return;
        }

        const body = await readJsonBody<SubmitTurnRequest>(req);
        if (typeof body.text !== 'string') {
          sendJson(res, 400, { error: 'text string is required' });
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();

        const abortController = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        });

        try {
          await engine.submitTurn(
            sessionId,
            body,
            (event) => writeSseEvent(res, event),
            abortController.signal,
          );
        } catch (err) {
          if (err instanceof SessionNotFoundError) {
            writeSseEvent(res, {
              type: 'turn.error',
              code: 'SESSION_NOT_FOUND',
              message: err.message,
              retryable: false,
            });
          } else {
            writeSseEvent(res, {
              type: 'turn.error',
              code: 'INTERNAL_ERROR',
              message: err instanceof Error ? err.message : String(err),
              retryable: true,
            });
          }
        } finally {
          if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }

      // GET /sessions/:id/unseen
      const unseenMatch = /^\/sessions\/([^/]+)\/unseen$/.exec(pathname);
      if (method === 'GET' && unseenMatch) {
        const sessionId = decodeURIComponent(unseenMatch[1]!);
        if (!engine.getSession(sessionId)) {
          sendJson(res, 404, { error: `Unknown session: ${sessionId}` });
          return;
        }
        const unseen = await engine.getUnseenMessages(sessionId);
        sendJson(res, 200, unseen);
        return;
      }

      // POST /sessions/:id/cancel
      const cancelMatch = /^\/sessions\/([^/]+)\/cancel$/.exec(pathname);
      if (method === 'POST' && cancelMatch) {
        const sessionId = decodeURIComponent(cancelMatch[1]!);
        const result = await engine.cancelTurn(sessionId);
        sendJson(res, 200, { sessionId, ...result });
        return;
      }

      // POST /ui/inspect
      if (method === 'POST' && pathname === '/ui/inspect') {
        const body = await readJsonBody<{ screenshot?: boolean }>(req);
        const report = await engine.inspect({
          screenshot: Boolean(body.screenshot),
        });
        sendJson(res, 200, report);
        return;
      }

      // POST /human/view
      if (method === 'POST' && pathname === '/human/view') {
        const result = await engine.launchHumanView();
        sendJson(res, result.launched ? 200 : 500, result);
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      if (!res.headersSent) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.startsWith('Invalid JSON body') ? 400 : 500;
        sendJson(res, status, { error: msg });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return {
    server,
    host,
    get port() {
      return boundPort;
    },
    get url() {
      return `http://${host}:${boundPort}`;
    },
    start() {
      return new Promise<string>((resolve, reject) => {
        server.once('error', reject);
        server.listen(initialPort, host, () => {
          server.off('error', reject);
          const addr = server.address();
          if (addr && typeof addr === 'object') {
            boundPort = addr.port;
          }
          resolve(`http://${host}:${boundPort}`);
        });
      });
    },
    stop() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
