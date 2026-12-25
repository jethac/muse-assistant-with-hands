import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  PermissionRequestPayload,
  PermissionResponsePayload,
} from '@muse-hands/shared';

export interface PermissionBrokerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  maxBodyBytes?: number;
  resolvePermission: (
    payload: PermissionRequestPayload,
  ) => Promise<PermissionResponsePayload>;
}

export interface PermissionBrokerAddress {
  host: string;
  port: number;
  url: string;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 7423;
const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;

function isValidPermissionPayload(value: unknown): value is PermissionRequestPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.summary !== 'string') return false;
  const call = record.call;
  if (!call || typeof call !== 'object' || Array.isArray(call)) return false;
  const callRec = call as Record<string, unknown>;
  if (typeof callRec.id !== 'string' || !callRec.id.trim()) return false;
  if (typeof callRec.tool !== 'string' || !callRec.tool.trim()) return false;
  if (
    callRec.args !== undefined &&
    (!callRec.args || typeof callRec.args !== 'object' || Array.isArray(callRec.args))
  ) {
    return false;
  }
  return true;
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (
      result:
        | { ok: true; value: unknown }
        | { ok: false; status: number; error: string },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        finish({ ok: false, status: 413, error: 'Payload too large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        finish({ ok: false, status: 400, error: 'Empty request body' });
        return;
      }
      try {
        finish({ ok: true, value: JSON.parse(raw) as unknown });
      } catch (err) {
        finish({
          ok: false,
          status: 400,
          error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });

    req.on('error', (err) => {
      finish({ ok: false, status: 400, error: err.message });
    });
  });
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown> | PermissionResponsePayload,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
  });
  res.end(payload);
}

/**
 * Localhost HTTP IPC broker (default 127.0.0.1:7423) allowing `packages/hands-mcp`
 * Custom Connector calls to route mutating approvals through the active ACP session's
 * `session/request_permission` dialog in T3 Code.
 */
export class PermissionBrokerServer {
  private readonly host: string;
  private readonly port: number;
  private readonly authToken?: string;
  private readonly maxBodyBytes: number;
  private readonly resolvePermission: PermissionBrokerOptions['resolvePermission'];
  private server: http.Server | null = null;
  private boundAddress: PermissionBrokerAddress | null = null;

  constructor(options: PermissionBrokerOptions) {
    this.host = options.host ?? DEFAULT_HOST;
    this.port = options.port ?? DEFAULT_PORT;
    this.authToken = options.authToken?.trim() || undefined;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.resolvePermission = options.resolvePermission;
  }

  address(): PermissionBrokerAddress | null {
    return this.boundAddress;
  }

  async start(): Promise<PermissionBrokerAddress> {
    if (this.boundAddress) return this.boundAddress;

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    this.server = server;
    this.boundAddress = {
      host: addr.address,
      port: addr.port,
      url: `http://${addr.address}:${addr.port}`,
    };
    return this.boundAddress;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundAddress = null;
    if (!server) return;

    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    if (!this.authToken) return true;
    const header = req.headers.authorization;
    return header === `Bearer ${this.authToken}`;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (reqUrl.pathname === '/health') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      sendJson(res, 200, { ok: true, service: 'muse-acp-permission-broker' });
      return;
    }

    if (reqUrl.pathname !== '/permission') {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    if (!this.isAuthorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    const bodyResult = await readJsonBody(req, this.maxBodyBytes);
    if (!bodyResult.ok) {
      sendJson(res, bodyResult.status, { error: bodyResult.error });
      return;
    }

    if (!isValidPermissionPayload(bodyResult.value)) {
      sendJson(res, 400, {
        error: 'Invalid PermissionRequestPayload: expected { call: { id, tool, args? }, summary }',
      });
      return;
    }

    try {
      const decision = await this.resolvePermission({
        ...bodyResult.value,
        call: {
          ...bodyResult.value.call,
          args: bodyResult.value.call.args ?? {},
        },
      });
      sendJson(res, 200, decision);
    } catch (err) {
      sendJson(res, 500, {
        error: `Permission resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
}
