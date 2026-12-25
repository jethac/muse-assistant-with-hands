import path from 'node:path';
import WebSocket from 'ws';
import type {
  A11yBridgeMethod,
  DriverMode,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  ScreenState,
  SelectorChain,
  UiNode,
} from '@muse-hands/shared';
import {
  AdbClient,
  DEFAULT_MUSE_PACKAGE,
  DEFAULT_REMOTE_ATTACHMENT_DIR,
  type AdbOptions,
} from './adb.js';
import type { EmulatorDriver } from './driver.js';
import { findNodeByChain } from './selectors.js';

export const DEFAULT_A11Y_PORT = 17420;

export interface A11yBridgeDriverOptions {
  adb?: AdbClient;
  adbOptions?: AdbOptions;
  localPort?: number;
  remotePort?: number;
  wsUrl?: string;
  skipAdbForward?: boolean;
  packageName?: string;
  rpcTimeoutMs?: number;
  remoteAttachmentDir?: string;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ScreenStateResult {
  screenState?: ScreenState;
  packageName?: string;
  activity?: string;
}

function sanitizeRemoteFilename(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base || `attachment_${Date.now()}`;
}

/**
 * Mode B production companion APK driver speaking JSON-RPC 2.0 over WebSocket
 * (`adb forward tcp:17420 tcp:17420` -> `com.jethac.musebridge`).
 */
export class A11yBridgeDriver implements EmulatorDriver {
  readonly mode: DriverMode = 'a11y-bridge';
  private readonly adb: AdbClient;
  private readonly localPort: number;
  private readonly remotePort: number;
  private readonly wsUrlOverride?: string;
  private readonly skipAdbForward: boolean;
  private readonly packageName: string;
  private readonly rpcTimeoutMs: number;
  private readonly remoteAttachmentDir: string;

  private serial = '';
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly deltaListeners = new Set<(text: string) => void>();
  private readonly screenStateListeners = new Set<(state: ScreenState) => void>();
  private cachedVersionCode: number | null = null;
  private cachedScreenState: ScreenState | null = null;

  constructor(options: A11yBridgeDriverOptions = {}) {
    this.adb = options.adb ?? new AdbClient(options.adbOptions);
    this.localPort = options.localPort ?? DEFAULT_A11Y_PORT;
    this.remotePort = options.remotePort ?? DEFAULT_A11Y_PORT;
    this.wsUrlOverride = options.wsUrl;
    this.skipAdbForward = options.skipAdbForward ?? false;
    this.packageName = options.packageName ?? DEFAULT_MUSE_PACKAGE;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 10_000;
    this.remoteAttachmentDir =
      options.remoteAttachmentDir ?? DEFAULT_REMOTE_ATTACHMENT_DIR;
  }

  onScreenStateChanged(listener: (state: ScreenState) => void): () => void {
    this.screenStateListeners.add(listener);
    return () => {
      this.screenStateListeners.delete(listener);
    };
  }

  async connect(serial: string): Promise<void> {
    this.serial = serial;

    if (!this.skipAdbForward) {
      await this.adb.forward(
        serial,
        `tcp:${this.localPort}`,
        `tcp:${this.remotePort}`,
      );
      try {
        this.cachedVersionCode = await this.adb.getPackageVersionCode(
          serial,
          this.packageName,
        );
      } catch {
        this.cachedVersionCode = null;
      }
    }

    const url = this.wsUrlOverride ?? `ws://127.0.0.1:${this.localPort}`;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;

      const onOpen = (): void => {
        ws.off('error', onError);
        resolve();
      };
      const onError = (err: Error): void => {
        ws.off('open', onOpen);
        reject(new Error(`Failed to connect to muse-a11y-bridge at ${url}: ${err.message}`));
      };

      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.on('message', (data) => this.handleMessage(data));
      ws.on('close', () => this.handleClose());
      ws.on('error', () => {
        // Handled by close/pending rejections after initial open
      });
    });

    await this.rpc('ping');
  }

  async disconnect(): Promise<void> {
    const ws = this.ws;
    this.ws = null;
    this.rejectAllPending(new Error('A11yBridgeDriver disconnected'));
    this.deltaListeners.clear();

    if (ws && ws.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
        setTimeout(() => resolve(), 500).unref();
      });
    } else if (ws) {
      ws.terminate();
    }

    if (this.serial && !this.skipAdbForward) {
      try {
        await this.adb.removeForward(this.serial, `tcp:${this.localPort}`);
      } catch {
        // Ignore cleanup errors
      }
    }
    this.serial = '';
  }

  private handleMessage(rawData: WebSocket.RawData): void {
    const text = Array.isArray(rawData)
      ? Buffer.concat(rawData).toString('utf8')
      : Buffer.isBuffer(rawData)
        ? rawData.toString('utf8')
        : Buffer.from(rawData).toString('utf8');

    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: JsonRpcResponse | JsonRpcNotification;
      try {
        msg = JSON.parse(trimmed) as JsonRpcResponse | JsonRpcNotification;
      } catch {
        continue;
      }

      if ('id' in msg && msg.id !== null && msg.id !== undefined) {
        const numericId = Number(msg.id);
        const call = this.pending.get(numericId);
        if (!call) continue;
        this.pending.delete(numericId);
        clearTimeout(call.timer);
        if (msg.error) {
          call.reject(
            new Error(
              `a11y-bridge RPC error ${msg.error.code}: ${msg.error.message}`,
            ),
          );
        } else {
          call.resolve(msg.result);
        }
        continue;
      }

      if ('method' in msg) {
        this.handleNotification(msg);
      }
    }
  }

  private handleNotification(msg: JsonRpcNotification): void {
    const params = msg.params ?? {};
    if (msg.method === 'stream.delta') {
      const candidate =
        typeof params.text === 'string'
          ? params.text
          : typeof params.snapshotText === 'string'
            ? params.snapshotText
            : '';
      if (candidate) {
        for (const listener of this.deltaListeners) {
          listener(candidate);
        }
      }
    } else if (msg.method === 'screen.stateChanged') {
      const state = params.screenState as ScreenState | undefined;
      if (state) {
        this.cachedScreenState = state;
        for (const listener of this.screenStateListeners) {
          listener(state);
        }
      }
    }
  }

  private handleClose(): void {
    this.ws = null;
    this.rejectAllPending(new Error('WebSocket connection to muse-a11y-bridge closed'));
  }

  private rejectAllPending(err: Error): void {
    for (const [id, call] of this.pending.entries()) {
      clearTimeout(call.timer);
      call.reject(err);
      this.pending.delete(id);
    }
  }

  async rpc<R = unknown, P = Record<string, unknown>>(
    method: A11yBridgeMethod,
    params?: P,
    timeoutMs = this.rpcTimeoutMs,
  ): Promise<R> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('A11yBridgeDriver WebSocket is not connected');
    }
    const id = this.nextId++;
    const payload: JsonRpcRequest<P> = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`a11y-bridge RPC timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as R),
        reject,
        timer,
      });

      ws.send(JSON.stringify(payload), (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async getForegroundApp(): Promise<{
    packageName: string;
    activity: string;
    versionCode: number | null;
  }> {
    const res = await this.rpc<ScreenStateResult>('screen.state');
    return {
      packageName: res.packageName ?? '',
      activity: res.activity ?? '',
      versionCode: this.cachedVersionCode,
    };
  }

  async detectScreenState(): Promise<ScreenState> {
    try {
      const res = await this.rpc<ScreenStateResult>('screen.state');
      const state = res.screenState ?? 'READY';
      this.cachedScreenState = state;
      return state;
    } catch {
      return this.cachedScreenState ?? 'EMULATOR_OFFLINE';
    }
  }

  async dumpTree(): Promise<UiNode> {
    const dumpTimeoutMs = Math.max(this.rpcTimeoutMs, 20_000);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.rpc<{ root?: UiNode } | UiNode>(
          'tree.snapshot',
          undefined,
          dumpTimeoutMs,
        );
        if (res && typeof res === 'object' && 'root' in res && res.root) {
          return res.root;
        }
        return res as UiNode;
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          if (
            this.serial &&
            err instanceof Error &&
            /not connected|closed/i.test(err.message)
          ) {
            try {
              await this.connect(this.serial);
            } catch {
              // Retry RPC after brief pause
            }
          }
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
      }
    }
    throw lastErr;
  }

  async findNode(chain: SelectorChain): Promise<UiNode | null> {
    const tree = await this.dumpTree();
    return findNodeByChain(tree, chain);
  }

  async click(node: UiNode): Promise<void> {
    await this.rpc('node.action', {
      nodeId: node.id,
      action: 'click',
    });
  }

  async setTextOrPaste(node: UiNode, text: string): Promise<void> {
    await this.rpc('clipboard.set', { text });
    try {
      await this.rpc('node.action', {
        nodeId: node.id,
        action: 'focus',
      });
    } catch {
      // Focus is optional if paste handles it
    }
    try {
      await this.rpc('node.action', {
        nodeId: node.id,
        action: 'paste',
      });
    } catch {
      await this.rpc('node.action', {
        nodeId: node.id,
        action: 'set_text',
        text,
      });
    }
  }

  async readClipboard(): Promise<string> {
    const res = await this.rpc<{ text?: string }>('clipboard.get');
    return typeof res?.text === 'string' ? res.text : '';
  }

  async watchTextDeltas(
    _containerChain: SelectorChain,
    onSnapshot: (text: string) => void,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;

    this.deltaListeners.add(onSnapshot);
    try {
      await this.rpc('stream.subscribe', {});
    } catch {
      this.deltaListeners.delete(onSnapshot);
      return;
    }

    await new Promise<void>((resolve) => {
      const cleanup = (): void => {
        this.deltaListeners.delete(onSnapshot);
        resolve();
      };
      if (signal.aborted) {
        cleanup();
        return;
      }
      signal.addEventListener('abort', cleanup, { once: true });
    });

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        await this.rpc('stream.unsubscribe', {}, 2_000);
      } catch {
        // Ignore unsubscribe error on teardown
      }
    }
  }

  async pushAttachment(localPath: string, remoteFilename: string): Promise<string> {
    if (!this.serial) {
      throw new Error('A11yBridgeDriver is not connected');
    }
    await this.adb.ensureRemoteDir(this.serial, this.remoteAttachmentDir);
    const remotePath = `${this.remoteAttachmentDir}/${sanitizeRemoteFilename(remoteFilename)}`;
    await this.adb.push(this.serial, localPath, remotePath);
    return remotePath;
  }

  async pullFile(remotePath: string, localPath: string): Promise<void> {
    if (!this.serial) {
      throw new Error('A11yBridgeDriver is not connected');
    }
    await this.adb.pull(this.serial, remotePath, localPath);
  }

  async screenshot(): Promise<Buffer> {
    if (!this.serial) {
      throw new Error('A11yBridgeDriver is not connected');
    }
    return this.adb.screencap(this.serial);
  }
}
