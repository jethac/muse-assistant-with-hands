import type {
  PermissionDecision,
  PermissionRequestPayload,
  PermissionResponsePayload,
} from '@muse-hands/shared';
import type { PermissionCallback, PermissionRequest } from '@muse-hands/hands-runtime';

const VALID_DECISIONS = new Set<PermissionDecision>([
  'allow_once',
  'allow_session',
  'deny',
]);

export interface HttpPermissionBrokerOptions {
  /** URL of the local ACP permission broker endpoint (e.g. http://127.0.0.1:7423/permission). */
  brokerUrl?: string;
  /** Optional Bearer token sent to the permission broker. */
  authToken?: string;
  /** Request timeout in milliseconds (default: 120000). */
  timeoutMs?: number;
  /**
   * Decision returned when no broker URL is configured or if the broker is unreachable / returns invalid data.
   * Defaults to `'deny'` (fail-closed).
   */
  fallbackDecision?: PermissionDecision;
  /** Injectable fetch implementation for testing. */
  fetchImpl?: typeof fetch;
}

function isPermissionDecision(value: unknown): value is PermissionDecision {
  return typeof value === 'string' && VALID_DECISIONS.has(value as PermissionDecision);
}

/**
 * HTTP client forwarding mutating tool approval requests from `hands-mcp`
 * to a local `muse-hands-acp` permission broker (`POST /permission`).
 *
 * Fails closed (`'deny'`) by default when no broker URL is configured,
 * when the broker cannot be reached, or when its response is malformed.
 */
export class HttpPermissionBrokerClient {
  readonly brokerUrl: string | undefined;
  readonly timeoutMs: number;
  readonly fallbackDecision: PermissionDecision;
  private readonly authToken: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpPermissionBrokerOptions = {}) {
    const trimmed = options.brokerUrl?.trim();
    this.brokerUrl = trimmed ? trimmed : undefined;
    this.authToken = options.authToken?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.fallbackDecision = options.fallbackDecision ?? 'deny';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  get isConfigured(): boolean {
    return this.brokerUrl !== undefined;
  }

  async requestPermission(
    payload: PermissionRequestPayload,
    signal?: AbortSignal,
  ): Promise<PermissionDecision> {
    if (!this.brokerUrl) {
      return this.fallbackDecision;
    }

    const controller = new AbortController();
    const onExternalAbort = (): void => {
      controller.abort(signal?.reason);
    };
    if (signal) {
      if (signal.aborted) {
        return 'deny';
      }
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      controller.abort(new Error(`Permission broker request timed out after ${this.timeoutMs}ms`));
    }, this.timeoutMs);
    timer.unref?.();

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json',
      };
      if (this.authToken) {
        headers.authorization = `Bearer ${this.authToken}`;
      }

      const response = await this.fetchImpl(this.brokerUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        return this.fallbackDecision;
      }

      const body = (await response.json()) as Partial<PermissionResponsePayload> | null;
      if (body && isPermissionDecision(body.decision)) {
        return body.decision;
      }

      return this.fallbackDecision;
    } catch {
      return this.fallbackDecision;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /**
   * Adapts this HTTP broker client to a `HandsRuntime` `PermissionCallback`.
   */
  toPermissionCallback(getSessionId?: () => string | undefined): PermissionCallback {
    return async (req: PermissionRequest): Promise<PermissionDecision> => {
      const sessionId = getSessionId?.();
      const payload: PermissionRequestPayload = {
        call: req.call,
        summary: req.summary,
        ...(req.unifiedDiff !== undefined ? { unifiedDiff: req.unifiedDiff } : {}),
        ...(req.commandPreview !== undefined ? { commandPreview: req.commandPreview } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      };
      return this.requestPermission(payload);
    };
  }
}

export function createPermissionCallback(
  client: HttpPermissionBrokerClient,
  getSessionId?: () => string | undefined,
): PermissionCallback {
  return client.toPermissionCallback(getSessionId);
}
